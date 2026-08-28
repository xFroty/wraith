/**
 * Assets imported with `with { type: "file" }` (§11).
 *
 * The loader hands back a **path**, not the contents — on disk when running
 * from source, inside the compiled binary's virtual filesystem otherwise. That
 * is the whole reason this mechanism belongs to `apps/*`: turning a path into
 * text needs the filesystem, which the core may not touch (§4, §8.2.1).
 */

declare module "*.md" {
  const path: string;
  export default path;
}

/** The vendored ripgrep, extensionless so one name covers every platform. */
declare module "*/vendor/rg" {
  const path: string;
  export default path;
}
