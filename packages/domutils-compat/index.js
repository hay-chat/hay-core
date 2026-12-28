// domutils 4 carries the fixes for GHSA-42h4-gpjh-8xhf, GHSA-67qx-9g9r-35qr and
// the related advisories, but dropped these re-exports. css-select 5 and
// cheerio-select 2 (under cheerio and juice) still call them.
// TODO: delete this package and its override once a cheerio release asks for domutils 4.
export * from "domutils-upstream";
export { hasChildren, isCDATA, isComment, isDocument, isTag, isText } from "domhandler";
