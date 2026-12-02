import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Product, Part } from '../../lib/catalog';
import ProductEditor, { type AdmProduct } from './ProductEditor';
import sections from '../../data/sections.json';
import GhConnect from './GhConnect';
import { PARTS_PATH, PRODUCTS_PATH, UPLOADS_DIR, buildOf, commit, humanError, fileToBase64, getToken, readJson, slugify, type FileChange } from './gh';

// Раздел «Товары» по образцу магазина Тильды (эталон – Elite Rose). С подключённым ключом GitHub изменения сохраняются
// в src/data/*.json одним коммитом, и сайт пересобирается (~1 минута). Без ключа – только просмотр.
// Перенос с Milovini 7c249a2. Импорта CSV нет: там он демо, файл в каталог не загружается. Разделы – дерево, поэтому слева подразделы с отступом, счётчик и фильтр раздела включают подразделы – как на сайте (inPart).

const fmt = (n: number | null) => (n == null ? '–' : n.toLocaleString('ru-RU').replace(/ /g, ' ') + ' ₽');
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const htmlToText = (h: string) => h.replace(/<br\s*\/?>/g, '\n').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');

const toAdm = (p: Product): AdmProduct => ({
  id: p.id, title: p.title, sku: p.sku ?? '', price: p.price, priceOld: p.priceOld, qty: p.stock == null ? '' : String(p.stock),
  mark: p.mark, descr: p.descr, text: htmlToText(p.text), images: p.images, parts: p.parts, path: p.path, visible: !p.hidden,
  seoTitle: (p as any).seoTitle ?? '', seoDescr: (p as any).seoDescr ?? '', weight: '', size: '',
});

interface Flat { id: string; title: string; depth: number; ids: string[] }
/** Дерево разделов → плоский список с глубиной; ids – раздел и все его подразделы (как inPart на сайте). */
function flatten(tree: Part[], depth = 0): Flat[] {
  const all = (p: Part): string[] => [p.id, ...p.children.flatMap(all)];
  return tree.flatMap((p) => [{ id: p.id, title: p.title, depth, ids: all(p) }, ...flatten(p.children, depth + 1)]);
}
/** Добавить раздел в дерево: в корень или внутрь родителя. */
function insertPart(tree: Part[], part: Part, parent: string | null): Part[] {
  if (!parent) return [...tree, part];
  return tree.map((p) => (p.id === parent ? { ...p, children: [...p.children, part] } : { ...p, children: insertPart(p.children, part, parent) }));
}
/** CSV в формате выгрузки Тильды – собирается в браузере после входа (открытых файлов в кабинете нет). */
function csvHref(rows: Product[], flat: Flat[], site: string) {
  const q = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const name = (id: string) => flat.find((f) => f.id === id)?.title ?? id;
  const head = ['SKU', 'Category', 'Title', 'Description', 'Text', 'Photo', 'Price', 'Price Old', 'Quantity', 'Mark', 'Hidden', 'Url'];
  const body = rows.map((p) => [p.sku ?? '', p.parts.map(name).join(';'), p.title, p.descr, p.text.replace(/<[^>]+>/g, ' ').trim(),
    p.images.map((im) => `${site}${im}-1000.webp`).join(' '), p.price ?? '', p.priceOld ?? '', p.stock ?? '', p.mark, p.hidden ? 'yes' : '', `${site}${p.path}`].map(q).join(';'));
  return 'data:text/csv;charset=utf-8,' + encodeURIComponent('\ufeff' + [head.join(';'), ...body].join('\r\n'));
}

/** Адрес нового товара: /catalog/<раздел>/<товар-из-названия>, как у снятых с донора; занятый – с номером. */
function newPath(p: AdmProduct, taken: Product[]): string {
  const sec = sections.find((s) => p.parts.includes(s.part));
  const first = `/catalog/${sec ? sec.slug + '/' : ''}${slugify(p.title)}`;
  const used = new Set([...taken.map((x) => x.path), ...sections.map((s) => `/catalog/${s.slug}`)]);
  let path = first;
  for (let n = 2; used.has(path); n++) path = `${first}-${n}`;
  return path;
}

/** Переставить товар на шаг вверх (-1) или вниз (1): меняется местами с ближайшим соседом, который
 *  виден в текущем списке (внутри раздела или поиска – с соседом по этому же списку, а не по всему каталогу).
 *  Порядок товаров на сайте – это порядок записей в products.json, отдельного поля сортировки нет. */
function moveOne(list: Product[], id: string, dir: -1 | 1, within: Set<string>): Product[] {
  const i = list.findIndex((x) => x.id === id);
  if (i < 0) return list;
  let j = i + dir;
  while (j >= 0 && j < list.length && !within.has(list[j].id)) j += dir;
  if (j < 0 || j >= list.length) return list;
  const out = [...list];
  [out[i], out[j]] = [out[j], out[i]];
  return out;
}

/** Перетаскивание: вынуть товар и поставить на место другого (ниже цели – после неё, выше – перед). */
function moveBefore(list: Product[], id: string, targetId: string): Product[] {
  if (id === targetId) return list;
  const from = list.findIndex((x) => x.id === id);
  const to = list.findIndex((x) => x.id === targetId);
  if (from < 0 || to < 0) return list;
  const out = [...list];
  const [item] = out.splice(from, 1);
  const t = out.findIndex((x) => x.id === targetId);
  out.splice(from < to ? t + 1 : t, 0, item);
  return out;
}

/** Разложить свежий список по нашему порядку. Товары, которых мы не знаем (их добавили в другой вкладке),
 *  остаются на своих местах – так сохранение порядка не роняет чужую правку. */
function applyOrder(list: Product[], ids: string[]): Product[] {
  const pos = new Map(ids.map((id, i) => [id, i]));
  const known = list.filter((p) => pos.has(p.id)).sort((a, b) => pos.get(a.id)! - pos.get(b.id)!);
  let k = 0;
  return list.map((p) => (pos.has(p.id) ? known[k++] : p));
}

type Status = { kind: 'idle' | 'saving' | 'building' | 'done' | 'error'; text: string; sha?: string };

export default function ProductsAdmin({ items, parts: initParts, base }: { items: Product[]; parts: Part[]; base: string }) {
  const [raw, setRaw] = useState<Product[]>(items);
  const [parts, setParts] = useState<Part[]>(initParts);
  const [connected, setConnected] = useState(false);
  const [showConnect, setShowConnect] = useState(false);
  const [part, setPart] = useState('all');
  const [q, setQ] = useState('');
  const [sort, setSort] = useState('site');
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [edit, setEdit] = useState<AdmProduct | null>(null);
  const [newPart, setNewPart] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>({ kind: 'idle', text: '' });

  // С ключом – берём свежие данные прямо из репозитория: собранный сайт отстаёт на время сборки.
  // Счётчик сохранений: подгрузка, начатая до сохранения, не должна затереть его результат (найдено живым тестом 18.10.2026).
  const saves = useRef(0);
  const rawRef = useRef(raw);
  rawRef.current = raw;
  const reload = async () => {
    const mark = saves.current;
    const [p, pt] = await Promise.all([readJson<Product[]>(PRODUCTS_PATH), readJson<Part[]>(PARTS_PATH)]);
    if (mark === saves.current) { setRaw(p); setParts(pt); }
  };
  useEffect(() => { if (getToken()) { setConnected(true); reload().catch(() => setStatus({ kind: 'error', text: 'Не удалось загрузить данные из GitHub – проверьте ключ' })); } }, []);

  // Следим за сборкой сайта, которую запустил именно наш коммит (более ранние сборки не считаются).
  useEffect(() => {
    if (status.kind !== 'building' || !status.sha) return;
    const sha = status.sha;
    let stop = false;
    const tick = async () => {
      if (stop) return;
      try {
        const b = await buildOf(sha);
        if (b && b.status === 'completed') {
          setStatus(b.conclusion === 'success' ? { kind: 'done', text: 'Сайт обновлён – изменения уже на сайте' } : { kind: 'error', text: 'Сайт не обновился – сохраните ещё раз, а если повторится, напишите разработчику' });
          return;
        }
      } catch {}
      setTimeout(tick, 6000);
    };
    const t = setTimeout(tick, 8000);
    return () => { stop = true; clearTimeout(t); };
  }, [status.kind, status.sha]);

  const list = useMemo(() => raw.map(toAdm), [raw]);
  const flat = useMemo(() => flatten(parts), [parts]);
  const title = (id: string) => flat.find((p) => p.id === id)?.title ?? id;
  const idsOf = (id: string) => flat.find((p) => p.id === id)?.ids ?? [id];
  const [newParent, setNewParent] = useState('');

  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    const want = part === 'all' || part === 'hidden' ? [] : idsOf(part);
    let out = list.filter((p) => (part === 'all' || (part === 'hidden' ? !p.visible : p.parts.some((x) => want.includes(x)))) && (!s || p.title.toLowerCase().includes(s) || p.sku.toLowerCase().includes(s)));
    if (sort === 'price-asc') out = [...out].sort((a, b) => (a.price ?? 0) - (b.price ?? 0));
    if (sort === 'price-desc') out = [...out].sort((a, b) => (b.price ?? 0) - (a.price ?? 0));
    if (sort === 'name') out = [...out].sort((a, b) => a.title.localeCompare(b.title, 'ru'));
    return out;
  }, [list, part, q, sort, flat]);

  /** Сохранить изменение одним коммитом. Изменение – правило над списком товаров (и разделов), а не готовый список:
   *  перед записью данные читаются из репозитория заново, и правило накладывается на них. Так сохранение не откатывает
   *  чужие или более ранние правки (вторая вкладка, незавершённая подгрузка). */
  const persist = async (mut: (list: Product[]) => Product[], message: string, extra: FileChange[] = [], mutParts?: (pt: Part[]) => Part[],
                         opts: { local?: boolean; apply?: () => boolean } = {}) => {
    saves.current++;
    if (opts.local !== false) setRaw((r) => mut(r));
    if (mutParts) setParts((pt) => mutParts(pt));
    if (!connected) { setStatus({ kind: 'error', text: 'Изменение видно только у вас – подключите сохранение, чтобы оно попало на сайт' }); return; }
    setStatus({ kind: 'saving', text: 'Сохраняем…' });
    try {
      const [freshP, freshPt] = await Promise.all([readJson<Product[]>(PRODUCTS_PATH), mutParts ? readJson<Part[]>(PARTS_PATH) : Promise.resolve(null)]);
      const nextRaw = mut(freshP);
      const files: FileChange[] = [{ path: PRODUCTS_PATH, text: JSON.stringify(nextRaw, null, 1) + '\n' }, ...extra];
      let nextParts: Part[] | null = null;
      if (mutParts && freshPt) { nextParts = mutParts(freshPt); files.push({ path: PARTS_PATH, text: JSON.stringify(nextParts, null, 1) + '\n' }); }
      const sha = await commit(files, `Админка: ${message}`);
      saves.current++;
      // Пока шло сохранение, порядок могли подвинуть ещё – тогда список не трогаем, его допишет следующее сохранение.
      if (!opts.apply || opts.apply()) { setRaw(nextRaw); if (nextParts) setParts(nextParts); }
      setStatus({ kind: 'building', text: 'Сохранено. Сайт обновляется – обычно около минуты', sha });
    } catch (e: any) {
      setStatus({ kind: 'error', text: `Не сохранилось: ${humanError(e)}` });
    }
  };

  // Перестановки: в списке видно сразу, а в репозиторий уходят одним коммитом через пару секунд после
  // последнего клика – иначе каждая стрелка пересобирала бы сайт заново.
  // Порядок: стрелки и перетаскивание меняют список сразу и столько раз, сколько нужно. В репозиторий уходит
  // один коммит через полторы секунды после последнего движения – и сохраняется весь порядок целиком, а не шаги.
  // Счётчик orderN: если за время сохранения порядок подвинули ещё, ответ сервера список не трогает (иначе товар прыгал назад).
  const orderN = useRef(0);
  const orderTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const nudge = (next: (l: Product[]) => Product[]) => {
    orderN.current++;
    setRaw(next);
    setStatus((st) => (st.kind === 'error' || st.kind === 'done' ? { kind: 'idle', text: '' } : st));
    clearTimeout(orderTimer.current);
    orderTimer.current = setTimeout(() => {
      const mark = orderN.current;
      const ids = rawRef.current.map((p) => p.id);
      persist((fresh) => applyOrder(fresh, ids), 'порядок товаров', [], undefined, { local: false, apply: () => mark === orderN.current });
    }, 1500);
  };
  const move = (id: string, dir: -1 | 1) => { const within = new Set(shown.map((x) => x.id)); nudge((l) => moveOne(l, id, dir, within)); };
  useEffect(() => () => clearTimeout(orderTimer.current), []);

  // Перетаскивание строк (мышью на компьютере; на телефоне остаются стрелки)
  const [dragId, setDragId] = useState('');
  const [overId, setOverId] = useState('');
  const drop = (targetId: string) => {
    const id = dragId;
    setDragId(''); setOverId('');
    if (id && id !== targetId) nudge((l) => moveBefore(l, id, targetId));
  };

  const save = async (p: AdmProduct, files: File[]) => {
    if (!p.title.trim()) return setStatus({ kind: 'error', text: 'Укажите название товара' });
    if (p.visible && !p.price) return setStatus({ kind: 'error', text: 'Укажите цену – без неё товар на сайте не показывается' });
    if (p.visible && !p.images.length && !files.length) return setStatus({ kind: 'error', text: 'Добавьте хотя бы одно фото – без него товар на сайте не показывается' });
    const isNew = !p.id;
    const id = isNew ? String(Date.now()) : p.id;
    const old = raw.find((x) => x.id === id);
    const uploads: FileChange[] = [];
    const images = [...p.images];
    let n = images.reduce((m, im) => Math.max(m, Number(im.match(/-(\d+)$/)?.[1] ?? -1) + 1), 0);
    for (const f of files) {
      const ext = ({ 'image/png': 'png', 'image/webp': 'webp' } as Record<string, string>)[f.type] ?? 'jpg';
      uploads.push({ path: `${UPLOADS_DIR}/${id}-${n}.${ext}`, base64: await fileToBase64(f) });
      images.push(`/img/up/${id}-${n}`);
      n++;
    }
    const build = (old: Product | undefined, taken: Product[]): Product => ({
      ...(old ?? { sort: 0 }),
      id, path: old?.path ?? newPath(p, taken),
      // описание не трогали – сохраняем исходную разметку (<strong>Состав:</strong> и т. п.); правили – текст построчно
      title: p.title.trim(), descr: p.descr.trim(), text: old && p.text === htmlToText(old.text) ? old.text : esc(p.text.trim()).replace(/\n/g, '<br />'),
      price: p.price, priceOld: p.priceOld, mark: p.mark.trim(), stock: p.qty.trim() ? Number(p.qty.replace(/\D/g, '')) : null,
      parts: p.parts, images, sku: p.sku.trim(), hidden: !p.visible,
      ...(p.seoTitle ? { seoTitle: p.seoTitle } : {}), ...(p.seoDescr ? { seoDescr: p.seoDescr } : {}),
    } as Product);
    const next = build(old, raw);
    setEdit(null);
    if (!isNew && !uploads.length && JSON.stringify(old) === JSON.stringify(next)) return setStatus({ kind: 'done', text: 'Изменений нет – сохранять нечего' });
    await persist((list) => (isNew ? [build(undefined, list), ...list] : list.map((x) => (x.id === id ? build(x, list) : x))), `${isNew ? 'новый товар' : 'товар'} «${next.title}»`, uploads);
  };

  const remove = async (p: AdmProduct) => {
    if (!confirm(`Удалить товар «${p.title}» с сайта насовсем? Скрыть его можно переключателем «На сайте».`)) return;
    setEdit(null);
    await persist((list) => list.filter((x) => x.id !== p.id), `удалён товар «${p.title}»`);
  };

  const setVisible = (ids: string[], visible: boolean) =>
    persist((list) => list.map((x) => (ids.includes(x.id) ? { ...x, hidden: !visible } : x)), `${visible ? 'показано' : 'скрыто'} на сайте: ${ids.length} шт.`);

  const addToPart = (ids: string[], pid: string) =>
    persist((list) => list.map((x) => (ids.includes(x.id) && !x.parts.includes(pid) ? { ...x, parts: [...x.parts, pid] } : x)), `в раздел «${title(pid)}»: ${ids.length} шт.`);

  const createPart = async (name: string) => {
    const t = name.trim();
    if (!t) return;
    if (flat.some((p) => p.title.toLowerCase() === t.toLowerCase())) return setStatus({ kind: 'error', text: `Раздел «${t}» уже есть` });
    let id = slugify(t); while (flat.some((p) => p.id === id)) id += '-2';
    setNewPart(null);
    const ids = [...sel];
    const parent = newParent || null;
    await persist((list) => (ids.length ? list.map((x) => (ids.includes(x.id) ? { ...x, parts: [...x.parts, id] } : x)) : list), `новый раздел «${t}»${parent ? ` в «${title(parent)}»` : ''}${ids.length ? ` + ${ids.length} товаров` : ''}`, [], (pt) => insertPart(pt, { id, title: t, parent, children: [] }, parent));
    setNewParent('');
    setSel(new Set()); setPart(id);
  };

  const allOn = shown.length > 0 && shown.every((p) => sel.has(p.id));
  const toggle = (id: string) => { const s = new Set(sel); s.has(id) ? s.delete(id) : s.add(id); setSel(s); };
  const blank = (): AdmProduct => ({ id: '', title: '', sku: `TBP-${String(raw.length + 1).padStart(4, '0')}`, price: null, priceOld: null, qty: '', mark: '', descr: '', text: '', images: [], parts: part !== 'all' && part !== 'hidden' ? [part] : [], path: '', visible: true, seoTitle: '', seoDescr: '', weight: '', size: '' });

  return (
    <div>
      <div class={`sync sync--${connected ? 'on' : 'off'}`}>
        {connected ? (
          <>
            <span class="sync__dot" />
            <span>Сохранение подключено – изменения попадают на сайт</span>
            {status.kind !== 'idle' && <span class={`sync__st sync__st--${status.kind}`}>{status.text}</span>}
          </>
        ) : (
          <>
            <span class="sync__dot" />
            <span>Режим просмотра: изменения не сохраняются.</span>
            {status.kind === 'error' && <span class="sync__st sync__st--error">{status.text}</span>}
            <button class="btn primary" onClick={() => setShowConnect(true)}>Подключить сохранение</button>
          </>
        )}
      </div>

      <div class="pa">
        <aside class="pa__side">
          <p class="pa__cap">Разделы</p>
          <button class={part === 'all' ? 'on' : ''} onClick={() => setPart('all')}>Все товары<span>{list.length}</span></button>
          {flat.map((pt) => (
            <button class={`${part === pt.id ? 'on' : ''}${pt.depth ? ' sub' : ''}`} style={pt.depth ? `padding-left:${10 + pt.depth * 16}px` : ''} onClick={() => setPart(pt.id)}>{pt.title}<span>{list.filter((p) => p.parts.some((x) => pt.ids.includes(x))).length}</span></button>
          ))}
          <button class={part === 'hidden' ? 'on' : ''} onClick={() => setPart('hidden')}>Скрытые<span>{list.filter((p) => !p.visible).length}</span></button>
          {newPart === null ? (
            <button class="pa__addpart" onClick={() => setNewPart('')}>+ Добавить раздел</button>
          ) : (
            <form class="pa__newpart" onSubmit={(e) => { e.preventDefault(); createPart(newPart); }}>
              <input autoFocus placeholder="Название раздела" value={newPart} onInput={(e) => setNewPart((e.target as HTMLInputElement).value)} />
              <select value={newParent} onChange={(e) => setNewParent((e.target as HTMLSelectElement).value)} aria-label="Где создать">
                <option value="">В корне каталога</option>
                {flat.filter((f) => f.depth === 0).map((f) => <option value={f.id}>Внутри «{f.title}»</option>)}
              </select>
              <small class="muted">Раздел появится фильтром в каталоге, отдельная страница не создаётся</small>
              {sel.size > 0 && <small class="muted">Выбранные товары ({sel.size}) попадут в него</small>}
              <div><button class="btn primary" type="submit">Создать</button><button class="btn ghost" type="button" onClick={() => setNewPart(null)}>Отмена</button></div>
            </form>
          )}
        </aside>

        <section class="pa__main">
          <div class="tools">
            <h1>{part === 'all' ? 'Все товары' : part === 'hidden' ? 'Скрытые товары' : title(part)} <span class="muted" style="font-size:15px;font-weight:400">{shown.length}</span></h1>
            <input type="search" placeholder="Название или артикул" value={q} onInput={(e) => setQ((e.target as HTMLInputElement).value)} />
            <select value={sort} onChange={(e) => setSort((e.target as HTMLSelectElement).value)} aria-label="Сортировка">
              <option value="site">Как на сайте</option><option value="name">По названию</option>
              <option value="price-asc">Сначала дешевле</option><option value="price-desc">Сначала дороже</option>
            </select>
            <a class="btn" href={csvHref(raw, flat, (typeof location !== 'undefined' ? location.origin : '') + base)} download="tsvetibezpovoda-products.csv">⇩ Экспорт CSV</a>
            <button class="btn primary" onClick={() => { setStatus((s) => (s.kind === 'error' ? { kind: 'idle', text: '' } : s)); setEdit(blank()); }}>+ Добавить товар</button>
          </div>

          {sel.size > 0 && (
            <div class="pa__bulk">
              <b>Выбрано: {sel.size}</b>
              <button class="btn" onClick={() => { setVisible([...sel], false); setSel(new Set()); }}>Скрыть с сайта</button>
              <button class="btn" onClick={() => { setVisible([...sel], true); setSel(new Set()); }}>Показать на сайте</button>
              <select class="btn" value="" onChange={(e) => { const v = (e.target as HTMLSelectElement).value; if (v) { addToPart([...sel], v); setSel(new Set()); } }}>
                <option value="">Добавить в раздел…</option>{flat.map((pt) => <option value={pt.id}>{'  '.repeat(pt.depth)}{pt.depth ? '– ' : ''}{pt.title}</option>)}
              </select>
              <button class="btn ghost" onClick={() => setNewPart('')}>+ Новый раздел из выбранных</button>
              <button class="btn ghost" onClick={() => setSel(new Set())}>Снять выбор</button>
            </div>
          )}

          <div class="pt">
            <div class="pt__head">
              <label><input type="checkbox" checked={allOn} onChange={() => setSel(allOn ? new Set() : new Set(shown.map((p) => p.id)))} aria-label="Выбрать все" /></label>
              <span></span><span>Товар</span><span>Разделы</span><span>Цена</span><span>Остаток</span><span>На сайте</span><span title="Строку можно перетащить мышью">Порядок</span>
            </div>
            {shown.map((p, i) => (
              <div
                class={`pt__row${sel.has(p.id) ? ' is-sel' : ''}${p.visible ? '' : ' is-off'}${dragId === p.id ? ' is-drag' : ''}${overId === p.id && dragId !== p.id ? ' is-over' : ''}`}
                draggable={sort === 'site'}
                onDragStart={(e) => { setDragId(p.id); if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'; }}
                onDragOver={(e) => { if (dragId) { e.preventDefault(); setOverId(p.id); } }}
                onDragLeave={() => setOverId((v) => (v === p.id ? '' : v))}
                onDrop={(e) => { e.preventDefault(); drop(p.id); }}
                onDragEnd={() => { setDragId(''); setOverId(''); }}
                onClick={() => { if (dragId) return; setStatus((s) => (s.kind === 'error' ? { kind: 'idle', text: '' } : s)); setEdit(p); }}>
                <label onClick={(e) => e.stopPropagation()}><input type="checkbox" checked={sel.has(p.id)} onChange={() => toggle(p.id)} aria-label={`Выбрать ${p.title}`} /></label>
                {p.images[0] ? <img class="thumb" src={`${base}${p.images[0]}-480.webp`} alt="" loading="lazy" onError={(e) => ((e.target as HTMLImageElement).style.visibility = 'hidden')} /> : <span class="thumb" />}
                <div><span class="pname">{p.title}</span><span class="muted pt__sku">{p.sku || 'без артикула'}{p.mark && <i class="pt__mark">{p.mark}</i>}{!p.visible && <i class="pt__off">скрыт</i>}</span></div>
                <div>{p.parts.filter((id) => flat.some((f) => f.id === id)).map((id) => <span class="chip">{title(id)}</span>)}</div>
                <div class="pt__price"><b>{fmt(p.price)}</b>{p.priceOld && <s>{fmt(p.priceOld)}</s>}</div>
                <span class="muted">{p.qty || '∞'}</span>
                <label class="sw" onClick={(e) => e.stopPropagation()} title={p.visible ? 'Скрыть с сайта' : 'Показать на сайте'}>
                  <input type="checkbox" checked={p.visible} onChange={() => setVisible([p.id], !p.visible)} /><span />
                </label>
                {sort === 'site' ? (
                  <span class="pt__move" onClick={(e) => e.stopPropagation()}>
                    <button type="button" title="Выше" aria-label={`Переместить «${p.title}» выше`} disabled={i === 0} onClick={() => move(p.id, -1)}>▲</button>
                    <button type="button" title="Ниже" aria-label={`Переместить «${p.title}» ниже`} disabled={i === shown.length - 1} onClick={() => move(p.id, 1)}>▼</button>
                  </span>
                ) : <span class="pt__move pt__move--off" title="Порядок меняется в режиме «Как на сайте»" />}
              </div>
            ))}
            {shown.length === 0 && <p class="muted" style="padding:28px;text-align:center">Ничего не найдено</p>}
          </div>
        </section>
      </div>

      {edit && <ProductEditor error={status.kind === 'error' ? status.text : ''} product={edit} parts={flat} base={base} onClose={() => setEdit(null)} onSave={save} onDelete={remove} />}
      {showConnect && <GhConnect onClose={() => setShowConnect(false)} onConnected={(ok) => { setConnected(ok); setShowConnect(false); if (ok) reload(); }} />}
    </div>
  );
}
