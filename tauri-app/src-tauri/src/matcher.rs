// ============================================================
// 匹配引擎：Aho-Corasick 多模式匹配自动机
// 替代 ac.js + match-worker.js
// 匹配复杂度 O(文本长度 + 命中数)，长词优先取 reason
// ============================================================
use aho_corasick::AhoCorasick;
use std::collections::HashSet;

/// 过滤词条目信息（与 AC 模式串平行存储）
#[derive(Clone, Debug)]
pub struct PatternInfo {
    pub word: String,
    pub word_lower: String,
    pub category: String,
    pub library: String,
    pub char_len: usize,
}

/// 匹配命中结果
#[derive(Clone, Debug)]
pub struct MatchHit {
    pub id: i64,
    pub reason: String,
}

/// AC 匹配引擎
pub struct MatchEngine {
    ac: Option<AhoCorasick>,
    patterns: Vec<PatternInfo>,
}

impl MatchEngine {
    pub fn new() -> Self {
        Self { ac: None, patterns: Vec::new() }
    }

    /// 是否已构建
    pub fn is_built(&self) -> bool {
        self.ac.is_some()
    }

    /// 模式串数量
    pub fn size(&self) -> usize {
        self.patterns.len()
    }

    /// 构建自动机：rows = [(word, word_lower, category, library)]
    pub fn build(&mut self, rows: Vec<(String, String, String, String)>) -> (usize, u128) {
        let start = std::time::Instant::now();
        self.patterns.clear();
        let mut pattern_strings: Vec<String> = Vec::with_capacity(rows.len());

        for (word, word_lower, category, library) in rows {
            if word_lower.is_empty() {
                continue;
            }
            let char_len = word_lower.chars().count();
            pattern_strings.push(word_lower.clone());
            self.patterns.push(PatternInfo {
                word,
                word_lower,
                category,
                library,
                char_len,
            });
        }

        if pattern_strings.is_empty() {
            self.ac = None;
            return (0, start.elapsed().as_millis());
        }

        match AhoCorasick::new(&pattern_strings) {
            Ok(ac) => {
                self.ac = Some(ac);
                (self.patterns.len(), start.elapsed().as_millis())
            }
            Err(_) => {
                self.ac = None;
                (0, start.elapsed().as_millis())
            }
        }
    }

    /// 匹配单条文本，返回最佳（最长词）命中的 reason（格式 "类目|词"）
    /// disabled_libs: 禁用的词库集合
    /// disabled_cats: 禁用的 "词库|类目" 集合
    /// disabled_categories: 禁用的类目集合（不分库）
    pub fn match_text(
        &self,
        text: &str,
        disabled_libs: &HashSet<String>,
        disabled_cats: &HashSet<String>,
        disabled_categories: &HashSet<String>,
    ) -> Option<String> {
        let ac = self.ac.as_ref()?;
        let mut best: Option<&PatternInfo> = None;
        let mut best_len = 0usize;

        for mat in ac.find_overlapping_iter(text) {
            let idx = mat.pattern().as_usize();
            if idx >= self.patterns.len() {
                continue;
            }
            let w = &self.patterns[idx];
            // 按禁用列表过滤
            if disabled_libs.contains(&w.library) {
                continue;
            }
            if disabled_cats.contains(&format!("{}|{}", w.library, w.category)) {
                continue;
            }
            if disabled_categories.contains(&w.category) {
                continue;
            }
            // 长词优先
            if w.char_len > best_len {
                best_len = w.char_len;
                best = Some(w);
            }
        }

        best.map(|w| format!("{}|{}", w.category, w.word))
    }

    /// 批量匹配：items = [(id, text)]，返回命中的 [{id, reason}]
    pub fn match_batch(
        &self,
        items: &[(i64, String)],
        disabled_libs: &HashSet<String>,
        disabled_cats: &HashSet<String>,
        disabled_categories: &HashSet<String>,
    ) -> Vec<MatchHit> {
        let mut hits = Vec::new();
        for (id, text) in items {
            if let Some(reason) = self.match_text(text, disabled_libs, disabled_cats, disabled_categories) {
                hits.push(MatchHit { id: *id, reason });
            }
        }
        hits
    }
}

impl Default for MatchEngine {
    fn default() -> Self {
        Self::new()
    }
}