// Pulls a Google place ID and/or CID out of a Google Maps / Business Profile
// link, without fetching anything (short links like maps.app.goo.gl would need
// a request, which the worker does not make outside dataforseo/ and notify/).

const PLACE_ID_PARAM = /(?:[?&](?:query_place_id|place_id|placeid)=|place_id:)([A-Za-z0-9_-]{10,})/;
const BARE_PLACE_ID = /\b(ChI[A-Za-z0-9_-]{10,})/;
const CID_PARAM = /[?&](?:cid|ludocid)=(\d{5,25})\b/;

export type PlaceLink = { placeId: string | null; cid: string | null };

export function parsePlaceLink(link: string): PlaceLink {
  let text = link.trim();
  try {
    text = decodeURIComponent(text);
  } catch {
    // keep the raw text: a stray % is not worth failing over
  }
  const placeId = PLACE_ID_PARAM.exec(text)?.[1] ?? BARE_PLACE_ID.exec(text)?.[1] ?? null;
  const cid = CID_PARAM.exec(text)?.[1] ?? null;
  return { placeId, cid };
}
