// Vite serves a `?raw` import as the file's text. Used by
// static-assets-sync.test.ts to read the asset-first snapshot files,
// which have no extension to import as JSON.
declare module '*?raw' {
	const content: string
	export default content
}
