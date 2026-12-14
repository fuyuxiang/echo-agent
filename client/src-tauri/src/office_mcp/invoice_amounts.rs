use std::collections::HashSet;

use serde::Deserialize;
use serde_json::{json, Value};

const DECIMAL_PLACES: u32 = 8;
pub(super) const SCALE: i128 = 10_i128.pow(DECIMAL_PLACES);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    rows: Vec<InvoiceAmounts>,
    #[serde(default)]
    groups: Vec<Vec<usize>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct InvoiceAmounts {
    net: String,
    tax: String,
    stated_total: String,
}

#[derive(Default)]
struct Amounts {
    net: i128,
    tax: i128,
    stated_total: i128,
}

impl Amounts {
    fn expected_total(&self) -> i128 {
        self.net + self.tax
    }

    fn difference(&self) -> i128 {
        self.stated_total - self.expected_total()
    }
}

pub(super) fn check(args: Value) -> Result<Value, String> {
    let input: Input = serde_json::from_value(args)
        .map_err(|_| "金额核算只接受 rows 和可选的 groups，金额须为十进制字符串")?;
    if !(1..=100).contains(&input.rows.len()) {
        return Err("每批须核对 1 至 100 行金额".into());
    }
    if input.groups.len() > 24 {
        return Err("每批最多汇总 24 组金额".into());
    }
    let mut amounts = Vec::with_capacity(input.rows.len());
    let mut results = Vec::with_capacity(input.rows.len());
    for (index, row) in input.rows.into_iter().enumerate() {
        let parse = |field, value: &str| {
            parse_amount(value).ok_or_else(|| {
                format!(
                    "第 {} 行的 {field} 须为十进制金额（整数最多 18 位，小数最多 8 位）",
                    index + 1
                )
            })
        };
        let row = Amounts {
            net: parse("net", &row.net)?,
            tax: parse("tax", &row.tax)?,
            stated_total: parse("statedTotal", &row.stated_total)?,
        };
        let difference = row.difference();
        results.push(json!({
            "expectedTotal": format_amount(row.expected_total()),
            "difference": format_amount(difference),
            "matches": difference == 0
        }));
        amounts.push(row);
    }
    let mut groups = Vec::with_capacity(input.groups.len());
    for (index, group) in input.groups.into_iter().enumerate() {
        if group.is_empty() || group.len() > amounts.len() {
            return Err(format!("第 {} 组须引用至少一行已提交的金额", index + 1));
        }
        let mut totals = Amounts::default();
        let mut seen = HashSet::new();
        for number in group {
            let row = number
                .checked_sub(1)
                .and_then(|position| amounts.get(position))
                .ok_or_else(|| format!("第 {} 组引用的行号超出范围", index + 1))?;
            if !seen.insert(number) {
                return Err(format!("第 {} 组包含重复行号", index + 1));
            }
            totals.net += row.net;
            totals.tax += row.tax;
            totals.stated_total += row.stated_total;
        }
        groups.push(json!({
            "net": format_amount(totals.net),
            "tax": format_amount(totals.tax),
            "statedTotal": format_amount(totals.stated_total),
            "expectedTotal": format_amount(totals.expected_total()),
            "difference": format_amount(totals.difference()),
        }));
    }
    Ok(json!({ "rows": results, "groups": groups }))
}

pub(super) fn parse_amount(input: &str) -> Option<i128> {
    let (negative, unsigned) = match input.strip_prefix('-') {
        Some(value) => (true, value),
        None => (false, input),
    };
    let (integer, fraction) = match unsigned.split_once('.') {
        Some((_, "")) => return None,
        Some(parts) => parts,
        None => (unsigned, ""),
    };
    if !(1..=18).contains(&integer.len())
        || fraction.len() > DECIMAL_PLACES as usize
        || !integer
            .bytes()
            .chain(fraction.bytes())
            .all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    let integer = integer.parse::<i128>().ok()?;
    let fraction_value = if fraction.is_empty() {
        0
    } else {
        fraction.parse::<i128>().ok()? * 10_i128.pow(DECIMAL_PLACES - fraction.len() as u32)
    };
    let amount = integer * SCALE + fraction_value;
    Some(if negative { -amount } else { amount })
}

pub(super) fn format_amount(amount: i128) -> String {
    let unsigned = amount.abs();
    let integer = unsigned / SCALE;
    let fraction = unsigned % SCALE;
    let sign = if amount < 0 { "-" } else { "" };
    if fraction == 0 {
        return format!("{sign}{integer}");
    }
    let fractional = format!("{fraction:08}");
    format!("{sign}{integer}.{}", fractional.trim_end_matches('0'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_decimal_amounts_in_input_order() {
        let result = check(json!({"rows": [
            {"net":"0.1","tax":"0.2","statedTotal":"0.30"},
            {"net":"80","tax":"8","statedTotal":"90"},
            {"net":"-8.00000001","tax":"-1","statedTotal":"-9.00000002"},
            {"net":"999999999999999999.99999999","tax":"0.00000001","statedTotal":"0"}
        ]}))
        .unwrap();
        assert_eq!(
            result,
            json!({"rows": [
                {"expectedTotal":"0.3","difference":"0","matches":true},
                {"expectedTotal":"88","difference":"2","matches":false},
                {"expectedTotal":"-9.00000001","difference":"-0.00000001","matches":false},
                {"expectedTotal":"1000000000000000000","difference":"-1000000000000000000","matches":false}
            ], "groups": []})
        );
    }

    #[test]
    fn calculates_named_totals_from_the_same_rows() {
        let mut input = json!({"rows": [
            {"net":"100","tax":"13","statedTotal":"113"},
            {"net":"80","tax":"8","statedTotal":"90"},
            {"net":"0.10","tax":"0.20","statedTotal":"0.30"},
            {"net":"-10.50","tax":"-0.60","statedTotal":"-11.09"}
        ], "groups": [[1, 2, 3, 4], [4]]});
        let result = check(input.clone()).unwrap();
        assert_eq!(
            result["groups"],
            json!([
                {"net":"169.6","tax":"20.6","statedTotal":"192.21","expectedTotal":"190.2","difference":"2.01"},
                {"net":"-10.5","tax":"-0.6","statedTotal":"-11.09","expectedTotal":"-11.1","difference":"0.01"}
            ])
        );
        for bad in [json!([[1, 1]]), json!([[0]]), json!([[5]]), json!([[]])] {
            input["groups"] = bad;
            assert!(check(input.clone()).is_err());
        }
    }

    #[test]
    fn rejects_ambiguous_amounts_and_non_amount_inputs() {
        for bad in ["", "1.", ".1", "1,000", " 1", "1e1", "1.123456789", "1.-2"] {
            assert!(check(json!({"rows": [{"net":bad,"tax":"0","statedTotal":"1"}]})).is_err());
        }
        assert!(
            check(json!({"rows": [{"net":"1","tax":"0","statedTotal":"1","payer":"A"}]})).is_err()
        );
        assert!(check(json!({"rows": [{"net":1,"tax":"0","statedTotal":"1"}]})).is_err());
        assert!(check(json!({"rows": []})).is_err());
    }
}
