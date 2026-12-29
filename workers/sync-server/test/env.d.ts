/** The one Vite feature the tests use; Vite itself is only a transitive dependency. */
interface ImportMeta {
  glob<T>(pattern: string, options: { eager: true; import: "default" }): Record<string, T>;
}
