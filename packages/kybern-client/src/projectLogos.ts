// Project logos: the picture a person gave a project, on every machine. The daemon says which checkout has which logo;
// these helpers turn that into one answer per project as the lists show it.
import type { LogicalProject } from "./machineMerge.ts";
import type { FoundLogo, ProjectId, ProjectLogo, ProjectLogoSource } from "./types.ts";

export const PROJECT_LOGO_MAX_BYTES = 2 * 1024 * 1024;
/** What a person can pick: the daemon draws these, SVG included. */
export const PROJECT_LOGO_TYPES: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  svg: "image/svg+xml",
  ico: "image/x-icon",
};

export type LogoAssets = Pick<ProjectLogo, "asset_id" | "dark_asset_id">;

/**
 * The logo of every project id, those of other machines' checkouts included: a checkout the daemon doesn't list yet
 * (its machine is old, or just connected) has the logo of the project it is merged into.
 */
export function logosByProject(logos: readonly ProjectLogo[], projects: readonly LogicalProject[]): Map<ProjectId, LogoAssets> {
  const listed = new Map<ProjectId, LogoAssets>();
  for (const logo of logos) listed.set(logo.project_id, logo);
  if (!listed.size) return listed;
  const out = new Map(listed);
  for (const { instances } of projects) {
    const logo = instances.map(({ project }) => listed.get(project.id)).find(Boolean);
    if (logo) for (const { project } of instances) if (!out.has(project.id)) out.set(project.id, logo);
  }
  return out;
}

/** The picture for a background: the one made for a dark one, where the logo needs it. */
export const logoAsset = (logo: LogoAssets, dark: boolean): string => (dark && logo.dark_asset_id) || logo.asset_id;

/** What setting a found logo sends: its pictures, since it may be on another machine. */
export const foundSource = (found: FoundLogo): ProjectLogoSource => ({ from: "found", image: found.image, ...(found.dark_image ? { dark_image: found.dark_image } : {}) });

export const PROJECT_LOGO_COPY = {
  add: "Add a logo",
  change: "Change logo",
  title: (project: string) => `Logo for ${project}`,
  upload: "Upload image",
  remove: "Remove logo",
  /** A found logo's accessible name: where it is. */
  found: (path: string) => `Use ${path}`,
  current: "Current logo",
  wrongFile: "Use a PNG, JPEG, WebP, SVG or ICO image up to 2 MB.",
} as const;
