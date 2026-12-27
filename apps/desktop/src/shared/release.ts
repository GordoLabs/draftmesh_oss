// Filled in by build.mjs; an app run without it can only deploy once it has read the repository.
declare const __RELEASE_COMMIT__: string;
export const RELEASE_COMMIT: string = typeof __RELEASE_COMMIT__ === "string" ? __RELEASE_COMMIT__ : "0".repeat(40);
/** Where DraftMesh comes from unless the Deployer is told otherwise. */
export const RELEASE_REPOSITORY = "https://github.com/GordoLabs/draftmesh_oss";
export const RELEASE_BRANCH = "main";

declare const __APP_VERSION__: string;
/** For the server edition; the app asks Electron. */
export const APP_VERSION: string = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "0.0.0";
