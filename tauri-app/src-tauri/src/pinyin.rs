// ============================================================
// 汉字转拼音模块（供自定义字段名自动生成）
// 字典来源：常用汉字6763个（无声调，取最常用读音）
// ============================================================
use std::collections::HashMap;
use std::sync::OnceLock;

/// 拼音字典 JSON（编译时嵌入）
const PINYIN_DICT_JSON: &str = include_str!("pinyin_dict.json");

/// 预设常用中文字段名（电商推广领域，优先匹配）
pub const PRESET_FIELDS: &[(&str, &str)] = &[
    ("点击率", "click_rate"),
    ("点击量", "clicks"),
    ("展现量", "impressions"),
    ("转化率", "conv_rate"),
    ("转化量", "conversions"),
    ("花费", "cost"),
    ("收藏量", "favorites"),
    ("加购量", "cart_adds"),
    ("收藏率", "fav_rate"),
    ("加购率", "cart_rate"),
    ("收藏加购率", "fav_cart_rate"),
    ("投入产出比", "roi"),
    ("投产比", "roi"),
    ("投入产出", "roi"),
    ("千次展现成本", "cpm"),
    ("平均点击花费", "cpc"),
    ("平均排名", "avg_rank"),
    ("质量分", "quality_score"),
    ("匹配方式", "match_type"),
    ("出价", "bid_price"),
    ("状态", "status_text"),
    ("词包", "word_package"),
    ("词根", "word_root"),
    ("类目", "category_name"),
    ("类目名称", "category_name"),
    ("宝贝数量", "item_count"),
    ("当前宝贝数", "item_count"),
    ("在线商品数", "item_count"),
    ("商城点击占比", "mall_click_ratio"),
    ("买家好评率", "buyer_praise_rate"),
    ("直通车参考价", "ztc_ref_price"),
    ("飙升词", "rising_words"),
    ("黑马词", "dark_horse_words"),
    ("潜力词", "potential_words"),
    ("同行流量词", "peer_traffic_words"),
    ("同行转化词", "peer_conv_words"),
    ("热门搜索词", "hot_search_words"),
    ("长尾词", "long_tail_words"),
    ("大词", "big_words"),
    ("属性词", "attr_words"),
    ("营销词", "marketing_words"),
    ("核心词", "core_words"),
    ("修饰词", "modifier_words"),
    ("地域词", "region_words"),
    ("人群词", "crowd_words"),
    ("场景词", "scene_words"),
    ("风格词", "style_words"),
    ("材质词", "material_words"),
];

/// 获取 汉字→拼音 映射表（懒加载，只初始化一次）
fn char_map() -> &'static HashMap<char, String> {
    static MAP: OnceLock<HashMap<char, String>> = OnceLock::new();
    MAP.get_or_init(|| {
        let dict: HashMap<String, String> = serde_json::from_str(PINYIN_DICT_JSON)
            .expect("Failed to parse pinyin dict");
        let mut map = HashMap::with_capacity(7000);
        for (py, chars) in dict {
            for ch in chars.chars() {
                map.entry(ch).or_insert_with(|| py.clone());
            }
        }
        map
    })
}

/// 单字转拼音
pub fn char_to_pinyin(ch: char) -> Option<&'static str> {
    char_map().get(&ch).map(|s| s.as_str())
}

/// 字符串转拼音（逐字拼接，忽略非汉字非字母数字字符）
pub fn to_pinyin(s: &str) -> String {
    let map = char_map();
    let mut result = String::with_capacity(s.len() * 4);
    for ch in s.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            result.push(ch.to_ascii_lowercase());
        } else if let Some(py) = map.get(&ch) {
            result.push_str(py);
        }
    }
    result
}

/// 根据中文列名建议英文字段名
/// 1) 先查预设表（电商推广常用词精确匹配）
/// 2) 未命中则逐字转拼音拼接
/// 3) 全非汉字时回退为原字符清洗
pub fn suggest_field_name(title: &str) -> String {
    let t = title.trim();
    if t.is_empty() {
        return String::new();
    }
    // 1) 预设表精确匹配
    for (name, field) in PRESET_FIELDS {
        if *name == t {
            return field.to_string();
        }
    }
    // 2) 逐字转拼音
    let mut py = to_pinyin(t);
    // 3) 全非汉字时回退
    if py.is_empty() {
        py = t
            .to_lowercase()
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '_' {
                    c
                } else {
                    '_'
                }
            })
            .collect::<String>()
            .trim_matches('_')
            .to_string();
    }
    // 数字开头加 f_ 前缀
    if py.starts_with(|c: char| c.is_ascii_digit()) {
        py = format!("f_{}", py);
    }
    // 截断到40字符
    if py.chars().count() > 40 {
        py = py.chars().take(40).collect();
    }
    py
}

/// 反向映射：英文字段名 → 中文标题（用于补全旧数据缺失的中文标题）
pub fn get_field_title(field: &str) -> Option<&'static str> {
    for (title, f) in PRESET_FIELDS {
        if *f == field {
            return Some(title);
        }
    }
    None
}