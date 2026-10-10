/**
 * Assets imported with `with { type: "file" }`.
 *
 * The loader hands back a **path**, not the contents — on disk when running
 * from source, inside the compiled binary's virtual filesystem otherwise. The
 * mechanism belongs to `apps/*`: turning a path into text needs the
 * filesystem, which the core may not touch.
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
