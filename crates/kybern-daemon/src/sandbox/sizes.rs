//! The sizes a service offers, in the order a person reads them.

use kybern_protocol::SandboxSizeInfo;

use super::service::SizeFacts;

/// Smallest first, and exactly one of them is the size a box gets when none is asked for: the service's own, or the
/// smallest when it names none.
pub fn offered(facts: &[SizeFacts]) -> Vec<SandboxSizeInfo> {
    let mut sorted: Vec<&SizeFacts> = facts.iter().collect();
    sorted.sort_by_key(|size| (size.cpus, size.memory_mb, size.price_micros_per_hour));
    let usual = sorted.iter().position(|size| size.default).unwrap_or(0);
    let info = |(index, facts): (usize, &SizeFacts)| SandboxSizeInfo {
        id: facts.id.clone(),
        default: index == usual,
        cpus: facts.cpus,
        memory_mb: facts.memory_mb,
        disk_gb: facts.disk_gb,
        price_micros_per_hour: facts.price_micros_per_hour,
        currency: facts.currency.clone(),
    };
    sorted.into_iter().enumerate().map(info).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_size_is_offered_smallest_first_with_one_usual() {
        let size = |id: &str, cpus: u32, gb: u32, default: bool| SizeFacts {
            id: id.into(),
            cpus,
            memory_mb: gb * 1024,
            disk_gb: None,
            price_micros_per_hour: None,
            currency: None,
            default,
        };
        let shape = |facts: &[SizeFacts]| offered(facts).into_iter().map(|size| (size.id, size.default)).collect::<Vec<_>>();
        let named = |all: &[(&str, bool)]| all.iter().map(|(id, usual)| (id.to_string(), *usual)).collect::<Vec<_>>();
        let (s, m, l) = (size("s", 2, 4, false), size("m", 2, 8, true), size("l", 16, 32, false));
        assert_eq!(shape(&[l.clone(), m, s.clone()]), named(&[("s", false), ("m", true), ("l", false)]));
        assert_eq!(shape(&[l, s]), named(&[("s", true), ("l", false)]), "a service that names no usual size");
        assert!(offered(&[]).is_empty());
    }
}
