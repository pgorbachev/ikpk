export interface LegacySection {
  anchor: string;
  legacy_anchor?: string | null;
  visible: boolean;
}

export interface LegacySectionDestination {
  targetId: string;
  href: string;
}

/** Old ?section=N queries address the corresponding canonical #section-N. */
export function legacySectionTargetMap(sections: readonly LegacySection[]): Record<string, string> {
  const targets: Record<string, string> = {};
  for (const section of sections) {
    const canonical = /^section-(\d+)$/.exec(section.anchor);
    if (!section.visible || !canonical || targets[canonical[1]]) continue;
    targets[canonical[1]] = section.anchor;
  }
  return targets;
}

/** Returns a translated address only for a valid, visible legacy query target. */
export function translateLegacySectionQuery(
  input: string | URL,
  targets: Readonly<Record<string, string>>,
): LegacySectionDestination | null {
  const url = input instanceof URL ? new URL(input.href) : new URL(input, 'https://ikpk.su');
  if (url.hash) return null;
  const legacyNumber = url.searchParams.get('section');
  if (!legacyNumber || !/^\d+$/.test(legacyNumber)) return null;
  const targetId = targets[legacyNumber];
  if (!targetId) return null;
  url.searchParams.delete('section');
  url.hash = targetId;
  return { targetId, href: `${url.pathname}${url.search}${url.hash}` };
}
