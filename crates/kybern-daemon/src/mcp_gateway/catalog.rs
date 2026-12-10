//! The catalog of Settings → Tools (design `mcp-gateway`, D22), as the daemon needs it for agents'
//! proposals: an agent names a service by its id and the card uses the catalog's verified address, so no
//! agent invents a URL. The list people see is `apps/gpuix/src/mcp/catalog.ts`; a test keeps the two equal.

/// How a catalog service signs in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignIn {
    /// Kybern signs in with OAuth and dynamic client registration.
    OAuth,
    /// It answers without a sign-in.
    None,
    /// The person pastes a token, kept as a secret header (GitHub).
    Token,
}

impl SignIn {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::OAuth => "oauth",
            Self::None => "none",
            Self::Token => "token",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Entry {
    pub id: &'static str,
    pub name: &'static str,
    pub description: &'static str,
    pub url: &'static str,
    pub auth: SignIn,
}

const fn entry(id: &'static str, name: &'static str, description: &'static str, url: &'static str, auth: SignIn) -> Entry {
    Entry { id, name, description, url, auth }
}

pub const CATALOG: &[Entry] = &[
    entry("atlassian", "Atlassian", "Work with Jira and Confluence", "https://mcp.atlassian.com/v1/mcp", SignIn::OAuth),
    entry("buildkite", "Buildkite", "Read pipelines, builds and logs", "https://mcp.buildkite.com/mcp", SignIn::OAuth),
    entry("cloudflare", "Cloudflare", "Manage DNS, Workers, R2 and more", "https://mcp.cloudflare.com/mcp", SignIn::OAuth),
    entry("github", "GitHub", "Work with issues and pull requests", "https://api.githubcopilot.com/mcp/", SignIn::Token),
    entry("huggingface", "Hugging Face", "Search models, datasets and Spaces", "https://huggingface.co/mcp", SignIn::None),
    entry("intercom", "Intercom", "Search conversations and contacts", "https://mcp.intercom.com/mcp", SignIn::OAuth),
    entry("linear", "Linear", "Find, create and update issues", "https://mcp.linear.app/mcp", SignIn::OAuth),
    entry("neon", "Neon", "Branch and manage Postgres", "https://mcp.neon.tech/mcp", SignIn::OAuth),
    entry("netlify", "Netlify", "Create, deploy and manage sites", "https://netlify-mcp.netlify.app/mcp", SignIn::OAuth),
    entry("notion", "Notion", "Search, read and edit pages", "https://mcp.notion.com/mcp", SignIn::OAuth),
    entry("paypal", "PayPal", "Manage invoices and payments", "https://mcp.paypal.com/mcp", SignIn::OAuth),
    entry("posthog", "PostHog", "Query analytics and feature flags", "https://mcp.posthog.com/mcp", SignIn::OAuth),
    entry("prisma", "Prisma", "Manage Prisma Postgres databases", "https://mcp.prisma.io/mcp", SignIn::OAuth),
    entry("railway", "Railway", "Deploy and manage services", "https://mcp.railway.com/", SignIn::OAuth),
    entry("sentry", "Sentry", "Investigate errors and releases", "https://mcp.sentry.dev/mcp", SignIn::OAuth),
    entry("stripe", "Stripe", "Work with customers and payments", "https://mcp.stripe.com/", SignIn::OAuth),
    entry("supabase", "Supabase", "Query Postgres and manage projects", "https://mcp.supabase.com/mcp", SignIn::OAuth),
    entry("todoist", "Todoist", "Find, add and complete tasks", "https://ai.todoist.net/mcp", SignIn::OAuth),
    entry("vercel", "Vercel", "Manage deployments and read logs", "https://mcp.vercel.com/", SignIn::OAuth),
    entry("webflow", "Webflow", "Edit sites, pages and CMS content", "https://mcp.webflow.com/mcp", SignIn::OAuth),
];

/// The entry with this id, or whose name is this (any case, spaces ignored: "Hugging Face").
pub fn find(id: &str) -> Option<&'static Entry> {
    let wanted: String = id.chars().filter(|ch| !ch.is_whitespace() && *ch != '-' && *ch != '_').collect::<String>().to_lowercase();
    CATALOG.iter().find(|entry| {
        entry.id == wanted || entry.name.chars().filter(|ch| !ch.is_whitespace()).collect::<String>().to_lowercase() == wanted
    })
}

/// An address as the catalog compares it (the client's `sameAddress`): scheme and host lowercased, no
/// trailing slash, query or fragment.
pub fn same_address(left: &str, right: &str) -> bool {
    fn normal(text: &str) -> String {
        match reqwest::Url::parse(text.trim()) {
            Ok(url) => {
                let host = url.host_str().unwrap_or_default();
                let port = url.port().map(|port| format!(":{port}")).unwrap_or_default();
                format!("{}://{host}{port}{}", url.scheme(), url.path().trim_end_matches('/')).to_lowercase()
            }
            Err(_) => text.trim().to_lowercase(),
        }
    }
    normal(left) == normal(right)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The client's list is the one people see; agents must be offered the same services at the same addresses.
    #[test]
    fn matches_the_clients_catalog() {
        let source = include_str!("../../../../apps/gpuix/src/mcp/catalog.ts");
        let field = |line: &str, key: &str| -> Option<String> {
            let start = line.find(&format!("{key}: '"))? + key.len() + 3;
            let end = start + line[start..].find('\'')?;
            Some(line[start..end].to_string())
        };
        let client: Vec<(String, String, String, String, String)> = source
            .lines()
            .filter(|line| line.trim_start().starts_with("{ id: '"))
            .map(|line| {
                let get = |key| field(line, key).unwrap_or_else(|| panic!("{key} in {line}"));
                (get("id"), get("name"), get("description"), get("url"), get("auth"))
            })
            .collect();
        let ours: Vec<(String, String, String, String, String)> = CATALOG
            .iter()
            .map(|entry| (entry.id.into(), entry.name.into(), entry.description.into(), entry.url.into(), entry.auth.as_str().into()))
            .collect();
        assert_eq!(ours, client, "apps/gpuix/src/mcp/catalog.ts and this list must name the same services");
    }

    #[test]
    fn finds_an_entry_by_id_or_name() {
        assert_eq!(find("sentry").map(|entry| entry.url), Some("https://mcp.sentry.dev/mcp"));
        assert_eq!(find("Hugging Face").map(|entry| entry.id), Some("huggingface"));
        assert_eq!(find("LINEAR").map(|entry| entry.id), Some("linear"));
        assert!(find("acme").is_none());
        assert!(same_address("https://MCP.Sentry.dev/mcp/", "https://mcp.sentry.dev/mcp?x=1"));
        assert!(!same_address("https://mcp.sentry.dev/mcp", "https://mcp.sentry.dev/other"));
    }
}
