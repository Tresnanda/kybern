// Pictures and codes as agents really write them, turned into the catalog's own words inside the realm (`realm.ts`), before the
// session checks them: a picture made here meets the same rules for its source as one written out.
//
//   <Img url title>                      Image src caption
//   <Image src>Words</Image>             its caption
//   <Gallery images={[…]} />             Image children; a list of paths, or of objects
//   <Compare before after />             a Gallery that compares
//   <Grid>, <Stack direction="row">      of nothing but pictures: a Gallery, which knows their shapes
//   <QRCode>text</QRCode>                QrCode value
//
// Realm source, spliced into its function: it uses that function's own `element`, `push`, `wordsOf` and saved built-ins.
export const REALM_PARTS = `
var RENAMED = { __proto__: null, Img: "Image", img: "Image", Picture: "Image", Photo: "Image", Screenshot: "Image", Images: "Gallery", Pictures: "Gallery", Screenshots: "Gallery", ImageGallery: "Gallery", Compare: "Gallery", BeforeAfter: "Gallery", ImageCompare: "Gallery", QRCode: "QrCode", QR: "QrCode", Qr: "QrCode" };
var COMPARES = { __proto__: null, Compare: 1, BeforeAfter: 1, ImageCompare: 1 };
var LISTS = ["images", "pictures", "items", "screenshots", "photos", "shots"];
function worded(v) { return v === undefined || v === null || v === true || v === false ? "" : wordsOf(v, 0).trim(); }
function firstOf(src, names) {
  for (var k = 0; k < names.length; k++) { var v = src[names[k]]; if (v !== undefined && v !== null && v !== "" && typeof v !== "boolean" && typeof v !== "function") return v; }
  return undefined;
}
function picture(src, words) {
  if (typeof src === "string") src = { src: src };
  if (!src || typeof src !== "object") return null;
  if (src.$$k === ELEMENT) return src;
  var p = { src: firstOf(src, ["src", "url", "path", "source", "image", "file", "href"]) };
  var caption = firstOf(src, ["caption", "title", "description", "text", "name"]);
  if (caption === undefined && words) caption = words;
  if (caption !== undefined) p.caption = worded(caption);
  var plainOnes = ["alt", "label", "width", "height"];
  for (var k = 0; k < plainOnes.length; k++) if (src[plainOnes[k]] !== undefined) p[plainOnes[k]] = src[plainOnes[k]];
  if (typeof p.label === "object") p.label = worded(p.label);
  return element("Image", p, []);
}
function flat(kids, into, depth) {
  for (var k = 0; k < kids.length; k++) { if (isArray(kids[k]) && depth < 8) flat(kids[k], into, depth + 1); else push(into, kids[k]); }
  return into;
}
/** Whether a cell is one picture, by itself or stacked with its words. */
function pictured(kid) {
  if (!kid || kid.$$k !== ELEMENT) return false;
  if ((RENAMED[kid.type] || kid.type) === "Image") return true;
  if (kid.type !== "Stack" || (kid.props && kid.props.direction === "row")) return false;
  var inner = flat(kid.children, [], 0), found = 0;
  for (var k = 0; k < inner.length; k++) {
    var c = inner[k];
    if (c && c.$$k === ELEMENT) { if ((RENAMED[c.type] || c.type) === "Image") found++; else if (c.type !== "Text") return false; }
  }
  return found === 1;
}
function onlyPictures(raw) {
  var kids = flat(raw.children, [], 0), found = 0;
  for (var k = 0; k < kids.length; k++) {
    var kid = kids[k];
    if (kid === null || kid === undefined || typeof kid === "boolean" || (typeof kid === "string" && !kid.trim())) continue;
    if (!pictured(kid)) return false;
    found++;
  }
  return found > 1;
}
/** \`raw\` in the catalog's words, or as it is. */
function named(raw) {
  var type = RENAMED[raw.type] || raw.type, src = raw.props || {};
  if (((type === "Stack" && src.direction === "row") || type === "Grid") && onlyPictures(raw)) return { $$k: ELEMENT, type: "Gallery", props: null, children: raw.children, open: raw.open, key: raw.key };
  if (type !== "Image" && type !== "Gallery" && type !== "QrCode") return raw;
  var made;
  if (type === "Image") made = picture(src, wordsOf(raw, 0).trim());
  else if (type === "QrCode") {
    var value = firstOf(src, ["value", "data", "url", "text", "content", "src", "href"]);
    var said = { value: value === undefined ? wordsOf(raw, 0).trim() : value };
    var label = firstOf(src, ["label", "caption", "title"]);
    if (label !== undefined) said.label = worded(label);
    made = element("QrCode", said, []);
  } else {
    var kids = [], props = {}, names = objectKeys(src), before = src.before, after = src.after;
    for (var k = 0; k < names.length; k++) if (!BAD_KEYS[names[k]] && LISTS.indexOf(names[k]) < 0 && names[k] !== "before" && names[k] !== "after") props[names[k]] = src[names[k]];
    if (COMPARES[raw.type] || before || after) props.compare = true;
    var pair = [[before, "Before"], [after, "After"]];
    for (var p = 0; p < 2; p++) {
      var one = pair[p][0] ? picture(pair[p][0], "") : null;
      if (!one) continue;
      if (one.props && !one.props.label && !one.props.caption) one.props.label = pair[p][1];
      push(kids, one);
    }
    for (var l = 0; l < LISTS.length; l++) {
      var list = src[LISTS[l]];
      if (isArray(list)) for (var i = 0; i < list.length && i < L.nodes; i++) { var shown = picture(list[i], ""); if (shown) push(kids, shown); }
    }
    made = element("Gallery", props, kids.concat(raw.children));
  }
  made.open = raw.open;
  made.key = raw.key;
  return made;
}
`;
