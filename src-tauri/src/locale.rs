use std::sync::{
    atomic::{AtomicUsize, Ordering},
    LazyLock,
};

static LANGUAGE: AtomicUsize = AtomicUsize::new(0);
static CATALOGS: LazyLock<[serde_json::Value; 3]> = LazyLock::new(|| {
    [
        include_str!("../../src/locales/vi.json"),
        include_str!("../../src/locales/en.json"),
        include_str!("../../src/locales/ja.json"),
    ]
    .map(|source| serde_json::from_str(source).expect("Invalid bundled language catalog"))
});

pub fn set(language: &str) -> Result<(), String> {
    let index = match language {
        "vi" => 0,
        "en" => 1,
        "ja" => 2,
        _ => return Err("Unsupported language".into()),
    };
    LANGUAGE.store(index, Ordering::Relaxed);
    Ok(())
}

pub fn text(key: &str) -> String {
    CATALOGS[LANGUAGE.load(Ordering::Relaxed)][key]
        .as_str()
        .unwrap_or(key)
        .into()
}
