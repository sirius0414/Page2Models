// Let TypeScript accept stylesheet side-effect imports that esbuild bundles into app.css.
declare module "*.css";

/** Replaced by esbuild. An undefined value in source-level tests selects the development edition. */
declare const __STORE_EDITION__: boolean;
