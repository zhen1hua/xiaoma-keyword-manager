// ============================================================
// 文件解析模块：CSV / TXT / Excel(.xlsx/.xls)
// 替代 db.js 中的 parseCSV / parseTxt / parseExcel
// ============================================================
use calamine::{open_workbook_auto_from_rs, Data, Reader};
use std::collections::HashMap;
use std::io::Cursor;

/// 解析结果：表头 + 行数据（每行为 列名→值 的映射）
#[derive(Debug, Clone)]
pub struct ParsedFile {
    pub headers: Vec<String>,
    pub rows: Vec<HashMap<String, String>>,
}

/// 清洗关键词：全角空格→半角，连续空白→单空格，去首尾空格
pub fn clean_keyword(s: &str) -> String {
    s.replace('\u{3000}', " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// 解析 CSV 单行（支持引号转义："" → "）
pub fn parse_csv_line(line: &str) -> Vec<String> {
    let mut result = Vec::new();
    let mut cur = String::new();
    let mut in_q = false;
    let chars: Vec<char> = line.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if in_q {
            if ch == '"' {
                if i + 1 < chars.len() && chars[i + 1] == '"' {
                    cur.push('"');
                    i += 1;
                } else {
                    in_q = false;
                }
            } else {
                cur.push(ch);
            }
        } else {
            if ch == '"' {
                in_q = true;
            } else if ch == ',' {
                result.push(cur.clone());
                cur.clear();
            } else {
                cur.push(ch);
            }
        }
        i += 1;
    }
    result.push(cur);
    result
}

/// 解析 CSV 文本：去除 BOM，首行为表头，返回 { headers, rows }
pub fn parse_csv(text: &str) -> Option<ParsedFile> {
    // 去除 BOM
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let lines: Vec<&str> = text
        .split('\n')
        .flat_map(|l| l.split('\r'))
        .filter(|l| !l.trim().is_empty())
        .collect();
    if lines.len() < 2 {
        return None;
    }
    let headers: Vec<String> = parse_csv_line(lines[0]).iter().map(|h| h.trim().to_string()).collect();
    let mut rows = Vec::new();
    for line in &lines[1..] {
        let vals = parse_csv_line(line);
        let mut obj = HashMap::new();
        for (j, header) in headers.iter().enumerate() {
            let val = vals.get(j).map(|v| v.trim().to_string()).unwrap_or_default();
            obj.insert(header.clone(), val);
        }
        rows.push(obj);
    }
    Some(ParsedFile { headers, rows })
}

/// 解析 TXT 文件：每行一个关键词，全部映射到"关键词"列
pub fn parse_txt(text: &str) -> Option<ParsedFile> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let lines: Vec<String> = text
        .split('\n')
        .flat_map(|l| l.split('\r'))
        .map(|l| clean_keyword(l.trim()))
        .filter(|l| !l.is_empty())
        .collect();
    if lines.is_empty() {
        return None;
    }
    let rows: Vec<HashMap<String, String>> = lines
        .into_iter()
        .map(|l| {
            let mut obj = HashMap::new();
            obj.insert("关键词".to_string(), l);
            obj
        })
        .collect();
    Some(ParsedFile {
        headers: vec!["关键词".to_string()],
        rows,
    })
}

/// 解析 Excel（.xlsx/.xls）字节内容，输出与 parseCSV 一致的 { headers, rows }
/// 优先取含"关键词"表头的 sheet（跳过说明页），否则回退第一个有数据的 sheet
pub fn parse_excel(bytes: &[u8]) -> Result<Option<ParsedFile>, String> {
    let cursor = Cursor::new(bytes.to_vec());
    let mut workbook = open_workbook_auto_from_rs(cursor)
        .map_err(|e| format!("Excel 文件解析失败: {}", e))?;

    let sheet_names = workbook.sheet_names().to_vec();
    let mut fallback: Option<ParsedFile> = None;

    for name in &sheet_names {
        let range = match workbook.worksheet_range(name) {
            Ok(r) => r,
            Err(_) => continue,
        };
        let mut rows_iter = range.rows();
        // 第一行为表头
        let header_row = match rows_iter.next() {
            Some(r) => r,
            None => continue,
        };
        let headers: Vec<String> = header_row
            .iter()
            .map(|c| cell_to_string(c).trim().to_string())
            .filter(|h| !h.is_empty())
            .collect();
        if headers.is_empty() {
            continue;
        }
        let mut rows = Vec::new();
        for row in rows_iter {
            // 跳过空行
            let is_empty = row.iter().all(|c| cell_to_string(c).trim().is_empty());
            if is_empty {
                continue;
            }
            let mut obj = HashMap::new();
            for (j, header) in headers.iter().enumerate() {
                let val = row
                    .get(j)
                    .map(|c| cell_to_string(c).trim().to_string())
                    .unwrap_or_default();
                obj.insert(header.clone(), val);
            }
            rows.push(obj);
        }
        if rows.is_empty() {
            continue;
        }
        // 数据页优先（含"关键词"表头）
        if headers.iter().any(|h| h == "关键词") {
            return Ok(Some(ParsedFile { headers, rows }));
        }
        if fallback.is_none() {
            fallback = Some(ParsedFile { headers, rows });
        }
    }
    Ok(fallback)
}

/// calamine Data → String
fn cell_to_string(data: &Data) -> String {
    match data {
        Data::Empty => String::new(),
        Data::String(s) => s.clone(),
        Data::Float(f) => {
            // 整数不显示小数点
            if *f == f.trunc() && f.abs() < 1e15 {
                format!("{}", *f as i64)
            } else {
                format!("{}", f)
            }
        }
        Data::Int(i) => format!("{}", i),
        Data::Bool(b) => format!("{}", b),
        Data::DateTime(dt) => dt.to_string(),
        Data::DateTimeIso(s) => s.clone(),
        Data::DurationIso(s) => s.clone(),
        Data::Error(e) => format!("{:?}", e),
    }
}

/// 统一文件解析入口：按类型分派 Excel / txt / CSV
/// excel: Excel 文件字节内容（base64 解码后）
/// filename: 文件名（判断 .txt 后缀）
/// content: 文本内容（CSV/TXT）
pub fn parse_file(excel: Option<&[u8]>, filename: &str, content: &str) -> Result<Option<ParsedFile>, String> {
    if let Some(bytes) = excel {
        return parse_excel(bytes);
    }
    let lower = filename.to_lowercase();
    if lower.ends_with(".txt") {
        Ok(parse_txt(content))
    } else {
        Ok(parse_csv(content))
    }
}

/// 检测导入格式：A(推荐理由) / B(来源) / C(路径/节点)
pub fn detect_format(headers: &[String]) -> char {
    let h = headers.join(",");
    if h.contains("推荐理由") {
        return 'A';
    }
    if h.contains("来源") && !h.contains("路径") {
        return 'B';
    }
    if h.contains("路径") || h.contains("节点") {
        return 'C';
    }
    'A'
}

/// CSV 单元格转义：含逗号/引号/换行时用引号包裹
pub fn csv_cell(v: &str) -> String {
    if v.contains('"') || v.contains(',') || v.contains('\n') {
        format!("\"{}\"", v.replace('"', "\"\""))
    } else {
        v.to_string()
    }
}

/// base64 解码
pub fn base64_decode(s: &str) -> Result<Vec<u8>, String> {
    // 去除 data URI 前缀（如 data:application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;base64,）
    let s = if let Some(pos) = s.find(";base64,") {
        &s[pos + 8..]
    } else {
        s
    };
    base64_decode_raw(s)
}

/// 纯 base64 解码（无 data URI 前缀）
fn base64_decode_raw(s: &str) -> Result<Vec<u8>, String> {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let s: Vec<u8> = s.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    let mut result = Vec::with_capacity(s.len() * 3 / 4);
    let mut buf: u32 = 0;
    let mut bits = 0u32;
    for &b in &s {
        if b == b'=' {
            break;
        }
        let val = TABLE
            .iter()
            .position(|&t| t == b)
            .ok_or_else(|| format!("Invalid base64 character: {}", b as char))?;
        buf = (buf << 6) | val as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            result.push((buf >> bits) as u8);
        }
    }
    Ok(result)
}