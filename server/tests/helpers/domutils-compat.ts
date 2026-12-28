// packages/domutils-compat is ESM, and ts-jest cannot compile a linked package
// outside the server root, so Jest loads this CommonJS equivalent of it.
export * from "domutils-upstream";
export { hasChildren, isCDATA, isComment, isDocument, isTag, isText } from "domhandler";
