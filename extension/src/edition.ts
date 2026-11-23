/** Unbundled tests use the development edition. esbuild replaces this flag for each release. */
export const storeEdition = typeof __STORE_EDITION__ !== "undefined" && __STORE_EDITION__;
