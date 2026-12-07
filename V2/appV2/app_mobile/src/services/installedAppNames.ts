export type LaunchableAppPackages = Record<string, string[]>;
export type InstalledApp = { packageName: string; label: string | null };

const allTrailsPackage = 'com.alltrails.alltrails';

function normalizeLabel(label: string): string {
  return label.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Resolve only against this Android profile's launcher entries. One package may have several labels. */
export function installedAppsForName(name: string, apps: LaunchableAppPackages): InstalledApp[] {
  const requested = normalizeLabel(name);
  const joined = requested.replace(/ /g, '');
  const literal = new Map<string, string | null>();
  const exact = new Map<string, string | null>();
  const spacingVariants = new Map<string, string | null>();
  let officialAllTrails = false;
  let allTrailsLabel: string | null = null;

  for (const [label, packages] of Object.entries(apps)) {
    // An explicit installed package name lets users distinguish apps with identical labels.
    if (packages.includes(name)) return [{ packageName: name, label: null }];
    const normalized = normalizeLabel(label);
    const compact = normalized.replace(/ /g, '');
    if (packages.includes(allTrailsPackage)) {
      officialAllTrails = true;
      if (compact === 'alltrails' && (!allTrailsLabel || label === 'AllTrails')) allTrailsLabel = label;
    }
    if (compact === joined) {
      const matches = normalized === requested ? exact : spacingVariants;
      for (const id of packages) {
        if (label === name) literal.set(id, label);
        if (!matches.has(id)) matches.set(id, label);
      }
    }
  }

  const matches = literal.size ? literal : exact.size ? exact : spacingVariants;
  // The observed "OTrails" transcription can also be a real app. Keep both choices in that case.
  if (officialAllTrails && !matches.has(allTrailsPackage) && (joined === 'alltrails' || joined === 'otrails')) {
    matches.set(allTrailsPackage, allTrailsLabel);
  }
  return [...matches].map(([packageName, label]) => ({ packageName, label }));
}

function spokenName(name: string, apps: LaunchableAppPackages): InstalledApp[] {
  const literal = name.trim();
  const matches = installedAppsForName(literal, apps);
  const withoutEnding = literal.replace(/[\s.!。！?？,，;；:：、…]+$/, '');
  return matches.length || literal === withoutEnding || !withoutEnding
    ? matches : installedAppsForName(withoutEnding, apps);
}

/** ElevenLabs sometimes repeats a name after a sentence break in the same final transcript. */
export function installedAppsForUtterance(name: string, apps: LaunchableAppPackages): InstalledApp[] {
  const direct = spokenName(name, apps);
  if (direct.length) return direct;
  const words = name.trim();
  // A long passage is not a single repeated spoken name; avoid rescanning it for each word.
  if (words.length > 256) return [];
  const breaks = /[.!。！?？,，;；:：、…]+|\s+/g;
  let boundary: RegExpExecArray | null;
  while ((boundary = breaks.exec(words))) {
    const left = words.slice(0, boundary.index).trim();
    const right = words.slice(breaks.lastIndex).trim();
    if (!left || !right) continue;
    const first = spokenName(left, apps);
    if (!first.length) continue;
    const second = spokenName(right, apps);
    // Even aliases in one package can designate different home-screen activities.
    if (first.some(a => second.some(b => a.packageName === b.packageName && a.label === b.label))) {
      // If either spoken half was ambiguous, expose all its matches for an explicit choice.
      return [...new Map([...first, ...second].map(app => [app.packageName, app])).values()];
    }
  }
  return [];
}
