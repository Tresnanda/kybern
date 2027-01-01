//! Project logos: the picture a person gave a project, shown where its folder icon stands.
//!
//! A logo belongs to the project as the person sees it, the same repository on every machine, so it is kept as a
//! signed register on an exchange of its own (`peer.project_logos.sync`, [`crate::features::PROJECT_LOGOS_V1`])
//! and matched to projects by repository identity. The pictures travel by content hash (`peer.spaces.logo`).
use crate::{MachineId, ProjectId, SpaceProject};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// The logo of one checkout. Every checkout of the same repository is listed with the same logo, those of machines
/// that are offline or run an older Kybern included.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ProjectLogo {
    pub machine_id: MachineId,
    pub project_id: ProjectId,
    /// A 128 px square PNG at `/assets/{id}`, readable on a light background. The id follows from the content, so it
    /// is the same on every machine and never changes meaning.
    pub asset_id: Uuid,
    /// The same logo for a dark background, when it needs another one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dark_asset_id: Option<Uuid>,
}

/// `projects.logos` and `projects.logos.set`: every project that has a logo.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsLogosResult {
    pub logos: Vec<ProjectLogo>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsLogosFindParams {
    pub project_id: ProjectId,
}

/// A logo found in a project's files, drawn by the daemon: the file itself never reaches a client.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct FoundLogo {
    /// Where it is, from the project's folder.
    pub path: String,
    /// The [`ProjectLogo::asset_id`] it gets when it is set.
    pub asset_id: Uuid,
    /// Base64 PNG for a light background.
    pub image: String,
    /// Base64 PNG for a dark background, when it needs another one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dark_image: Option<String>,
}

/// Best first, and no two that look the same.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsLogosFindResult {
    pub logos: Vec<FoundLogo>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "from", rename_all = "snake_case")]
pub enum ProjectLogoSource {
    /// An uploaded picture: PNG, JPEG, WebP, ICO or SVG up to 2 MB.
    Upload { asset_id: Uuid },
    /// A [`FoundLogo`]'s pictures, which may come from another machine's checkout.
    Found {
        image: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        dark_image: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsLogosSetParams {
    pub project: SpaceProject,
    /// `null` takes the logo away.
    pub logo: Option<ProjectLogoSource>,
}
