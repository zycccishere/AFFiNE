const IGNORED_PATTERNS = [
  /\/package-lock\.json$/,
  /\/yarn\.lock$/,
  /\/\.git($|\/)/,
  /\/node_modules\/\.bin($|\/)/,
  /\.o(bj)?$/,
  /\/node_gyp_bins($|\/)/,
  /\.map$/,
  /\/test($|\/)/,
  /\/scripts($|\/)/,
  /\/examples($|\/)/,
  /\/docs($|\/)/,
  /\/README\.md$/,
  /\/forge\.config\.mjs$/,
  /\/dev-app-update\.yml$/,
  /\/resources\/app-update\.yml$/,
  /\/dist\/build-producer-electron\.json$/,
  /\/resources\/web-static\/build-producer-renderer\.json$/,
  /\/\.build-provenance\.lock$/,
] as const;

// Electron Packager 18 currently delegates its junk filtering to `junk@3`.
// We disable that implicit filter in Forge and own the equivalent predicate
// here so provenance and packaging cannot drift. Keeping it local also lets the
// split renderer producer run without installing the Electron workspace.
const PACKAGING_JUNK_BASENAME =
  /^npm-debug\.log$|^\..*\.swp$|^\.DS_Store$|^\.AppleDouble$|^\.LSOverride$|^Icon\r$|^\._.*|^\.Spotlight-V100(?:$|\/)|\.Trashes|^__MACOSX$|~$|^Thumbs\.db$|^ehthumbs\.db$|^Desktop\.ini$|@eaDir$/;

export const normalizePackagedPath = (value: string) => {
  const normalized = value.replaceAll('\\', '/');
  return normalized.startsWith('/') ? normalized : `/${normalized}`;
};

/**
 * This is the single ignore domain for both Electron Packager and provenance.
 * `packagerConfig.junk` is disabled so Packager cannot silently apply an
 * additional, different filter.
 */
export const shouldIgnorePackagedPath = (value: string) => {
  const normalized = normalizePackagedPath(value);
  const basename = normalized.slice(normalized.lastIndexOf('/') + 1);
  return (
    PACKAGING_JUNK_BASENAME.test(basename) ||
    IGNORED_PATTERNS.some(pattern => pattern.test(normalized))
  );
};

export const shouldIncludeRendererFile = (rendererRelativePath: string) =>
  !shouldIgnorePackagedPath(
    `/resources/web-static/${rendererRelativePath.replaceAll('\\', '/')}`
  );
