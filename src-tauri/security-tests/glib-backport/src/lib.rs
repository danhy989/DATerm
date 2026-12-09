//! Exercise every iterator entry point named in RUSTSEC-2024-0429.
//! CI runs these with optimizations, where the original invalid out-pointer
//! could remain null after the FFI call.
#[cfg(test)]
mod tests {
    use glib::prelude::*;

    #[test]
    fn string_iterator_reads_both_ends_and_skips_without_losing_bytes() {
        let strings = ["", "日本語", "Tiếng Việt", "last"];
        let value = strings.to_variant();
        assert_eq!(value.array_iter_str().unwrap().collect::<Vec<_>>(), strings);
        let mut iter = value.array_iter_str().unwrap();
        assert_eq!(iter.next(), Some(""));
        assert_eq!(iter.next_back(), Some("last"));
        assert_eq!(iter.nth(1), Some("Tiếng Việt"));
        assert_eq!(iter.next(), None);
        assert_eq!(iter.next_back(), None);
        assert_eq!(value.array_iter_str().unwrap().nth_back(2), Some("日本語"));
        assert_eq!(value.array_iter_str().unwrap().last(), Some("last"));
    }

    #[test]
    fn empty_and_exhausted_string_iterators_return_none() {
        let value = Vec::<String>::new().to_variant();
        assert_eq!(value.array_iter_str().unwrap().next(), None);
        assert_eq!(value.array_iter_str().unwrap().next_back(), None);
        assert_eq!(value.array_iter_str().unwrap().nth(1), None);
        assert_eq!(value.array_iter_str().unwrap().nth_back(1), None);
        assert_eq!(value.array_iter_str().unwrap().last(), None);
    }
}
