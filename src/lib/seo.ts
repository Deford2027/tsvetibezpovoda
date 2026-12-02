// Title и Description товара, когда в админке они не заполнены. Одно место на сайт и на админку:
// страница товара ставит их в <head>, а редактор показывает в подсказке и в примере выдачи,
// чтобы владелец видел, что уйдёт в поиск, и не заполнял поля руками без нужды.
import { SITE } from './site';

const rub = (n: number) => n.toLocaleString('ru-RU').replace(/ /g, ' ') + ' ₽';

export interface SeoSource { title: string; descr: string; price: number | null }

/** Поиск показывает около 65 знаков: имя магазина – только если помещается. */
export function autoTitle(p: SeoSource): string {
  const short = p.price ? `${p.title} – купить в Курске за ${rub(p.price)}` : p.title;
  const full = `${short} | ${SITE.name}`;
  return full.length <= 65 ? full : short;
}

export function autoDescr(p: SeoSource): string {
  const head = `${p.title}${p.descr ? ': ' + p.descr.toLowerCase() : ''}.`;
  return `${head}${p.price ? ` ${rub(p.price)}.` : ''} Доставка по Курску за 60 минут, открытка и средство по уходу в подарок.`;
}
