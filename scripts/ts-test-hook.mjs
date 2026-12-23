/** Resolve extensionless relative/absolute specifiers to .ts for node --test. */
export async function resolve(specifier, context, nextResolve) {
  const skip = specifier.startsWith('node:')
    || specifier.startsWith('file:')
    || /\.(ts|js|mjs|cjs|json)$/.test(specifier);
  if (!skip && (specifier.startsWith('.') || specifier.startsWith('/'))) {
    try {
      return await nextResolve(specifier + '.ts', context);
    } catch {
      // fall through to the original specifier
    }
  }
  return nextResolve(specifier, context);
}
