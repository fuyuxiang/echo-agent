//! Small, deterministic local operations. Does not evaluate model code.
use super::invoice_amounts::{format_amount, parse_amount, SCALE};
use chrono::{NaiveDate, NaiveTime};
use num_bigint::BigInt;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    operation: String,
    values: Vec<String>,
    labels: Option<Vec<String>>,
    places: Option<u32>,
}

fn ratio(a: impl Into<BigInt>, b: i128, places: u32) -> Result<Value, String> {
    if b == 0 {
        return Ok(Value::Null);
    }
    let units = 10i128.pow(places);
    // The product and decimal shift can exceed i128 even for a small final
    // amount. Round once, half away from zero, before narrowing the magnitude.
    let numerator = a.into();
    let negative = (numerator.sign() == num_bigint::Sign::Minus) != (b < 0);
    let denominator = b.unsigned_abs();
    let rounded = (numerator.magnitude() * units as u128 + denominator / 2) / denominator;
    let value = i128::try_from(rounded)
        .ok()
        .and_then(|n| n.checked_mul(SCALE / units))
        .ok_or("数值超出计算范围")?;
    Ok(json!(format_amount(if negative { -value } else { value })))
}

pub(super) fn calculate(mut args: Value) -> Result<Value, String> {
    if args.get("batch").is_none() {
        return calculate_one(args);
    }
    if args.as_object().map(|v| v.len()) != Some(1) {
        return Err("批量计算只能提供 batch".into());
    }
    let batch = args["batch"]
        .as_array_mut()
        .filter(|items| (1..=64).contains(&items.len()))
        .ok_or("每批支持 1 至 64 项计算")?;
    let mut remaining = 10000usize;
    let mut results = Vec::with_capacity(batch.len());
    for (i, request) in batch.iter_mut().enumerate() {
        remaining = remaining
            .checked_sub(request["values"].as_array().map_or(0, Vec::len))
            .ok_or("每批最多 10000 个输入值")?;
        results.push(calculate_one(request.take()).map_err(|e| format!("第 {} 项：{e}", i + 1))?);
    }
    Ok(json!({"results":results}))
}

fn calculate_one(mut args: Value) -> Result<Value, String> {
    // JSON integer literals survive parsing exactly. Keep decimal fractions
    // as strings so no binary floating-point approximation is introduced.
    if let Some(values) = args.get_mut("values").and_then(Value::as_array_mut) {
        for value in values {
            if value.is_i64() || value.is_u64() {
                *value = Value::String(value.to_string());
            }
        }
    }
    let Request {
        operation,
        values,
        labels,
        places,
    } = serde_json::from_value(args).map_err(|_| "使用 operation 和十进制字符串数组 values")?;
    let places = places.unwrap_or(2);
    let n = values.len();
    if !(1..=10000).contains(&n)
        || places > 8
        || values.iter().any(|s| s.is_empty() || s.len() > 256)
    {
        return Err("请提供 1 至 10000 项和 0 至 8 位小数".into());
    }
    let pair = || {
        if n == 2 {
            Ok(())
        } else {
            Err("该运算每次需要两项。多组数据请用 batch，每组单独提供 operation 和两个 values")
        }
    };
    match operation.as_str() {
        "days_between" => {
            pair()?;
            let date = |s: &str| {
                NaiveDate::parse_from_str(s, "%Y-%m-%d").map_err(|_| "日期须为 YYYY-MM-DD")
            };
            return Ok(
                json!({"days":(date(&values[1])?-date(&values[0])?).num_days(),"includesEnd":false}),
            );
        }
        "overlap" => {
            let (pairs, remainder) = values.as_chunks::<2>();
            if !remainder.is_empty() {
                return Err("时间须为开始和结束成对给出".into());
            }
            let time =
                |s: &str| NaiveTime::parse_from_str(s, "%H:%M").map_err(|_| "时间须为 HH:MM");
            let mut start = NaiveTime::MIN;
            let mut end = NaiveTime::from_hms_opt(23, 59, 59).unwrap();
            for [begin, finish] in pairs {
                let (a, b) = (time(begin)?, time(finish)?);
                if a >= b {
                    return Err("仅支持同一天且结束晚于开始".into());
                }
                start = start.max(a);
                end = end.min(b);
            }
            return Ok(if start >= end {
                json!({"overlap":null,"minutes":0})
            } else {
                json!({"overlap":[start.format("%H:%M").to_string(),end.format("%H:%M").to_string()],"minutes":(end-start).num_minutes()})
            });
        }
        "unique" => {
            let mut seen = HashSet::new();
            let rows = values
                .iter()
                .filter(|s| seen.insert(s.as_str()))
                .collect::<Vec<_>>();
            return Ok(json!({"count":rows.len(),"values":rows}));
        }
        _ => {}
    }
    if operation == "rank" && values.iter().any(|v| parse_amount(v).is_none()) {
        return Err(
            "排名只支持数值。若需统计类别，请用 group_sum，将类别放入 labels，每行的值填 1".into(),
        );
    }
    let nums = values
        .iter()
        .map(|s| parse_amount(s).ok_or("请输入不带单位的十进制数字，最多 18 位整数、8 位小数"))
        .collect::<Result<Vec<_>, _>>()?;
    let sum = nums.iter().sum::<i128>();
    let result = match operation.as_str() {
        "sum" => ratio(sum, SCALE, places)?,
        "average" => ratio(sum, SCALE * n as i128, places)?,
        "funnel" => {
            if n < 2
                || nums.iter().any(|v| *v < 0 || v % SCALE != 0)
                || nums.windows(2).any(|w| w[0] < w[1])
            {
                return Err(
                    "请按先后顺序提供非负、逐级不增的累计人数，不能直接使用各阶段停留数".into(),
                );
            }
            let steps = nums
                .windows(2)
                .map(|w| ratio(w[1] * 100, w[0], places))
                .collect::<Result<Vec<_>, _>>()?;
            json!({"overallPercent":ratio(nums[n-1]*100,nums[0],places)?,"stepPercent":steps})
        }
        "rank" => {
            let mut order = (0..n).collect::<Vec<_>>();
            order.sort_by_key(|i| std::cmp::Reverse(nums[*i]));
            json!({"descendingRows":order.iter().map(|i|i+1).collect::<Vec<_>>()})
        }
        "group_sum" => {
            let labels = labels
                .filter(|l| l.len() == n && l.iter().all(|s| !s.is_empty() && s.len() <= 128))
                .ok_or("labels 和 values 必须一一对应，同一分组的每行都要填写相同名称")?;
            let mut groups = BTreeMap::new();
            for (key, value) in labels.into_iter().zip(nums) {
                *groups.entry(key).or_insert(0i128) += value;
            }
            let rows = groups
                .into_iter()
                .map(|(label, s)| Ok(json!({"label":label,"sum":ratio(s,SCALE,places)?})))
                .collect::<Result<Vec<_>, String>>()?;
            json!(rows)
        }
        op => {
            pair()?;
            let (a, b) = (nums[0], nums[1]);
            match op {
                "difference" => ratio(a - b, SCALE, places)?,
                "product" => ratio(BigInt::from(a) * b, SCALE * SCALE, places)?,
                "divide" => ratio(a, b, places)?,
                "percent" => ratio(a * 100, b, places)?,
                "growth" => ratio((a - b) * 100, b, places)?,
                "margin" => ratio((a - b) * 100, a, places)?,
                _ => return Err("不支持的计算".into()),
            }
        }
    };
    let undefined =
        result.is_null() || (operation == "funnel" && result["overallPercent"].is_null());
    let mut answer = json!({"operation":operation,"count":n,"result":result,"undefined":undefined});
    if operation == "funnel" {
        answer["partiallyUndefined"] = json!(
            !undefined
                && result["stepPercent"]
                    .as_array()
                    .is_some_and(|steps| steps.iter().any(Value::is_null))
        );
    }
    Ok(answer)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn round_only_after_exact_product_and_scaling() {
        let product = |a: &str, b: &str, places: u32| {
            calculate(json!({"operation":"product","values":[a,b],"places":places}))
        };
        for places in [2, 8] {
            assert_eq!(
                product("100000000", "10000000", places).unwrap()["result"],
                "1000000000000000"
            );
            assert_eq!(
                product("1000000000000000", "1000000000", places).unwrap()["result"],
                "1000000000000000000000000"
            );
        }
        assert_eq!(
            product("-0.00000001", "0.5", 8).unwrap()["result"],
            "-0.00000001"
        );
        assert!(product("999999999999999999", "999999999999999999", 8).is_err());
        assert_eq!(ratio(1, -8, 2).unwrap(), "-0.13");
    }

    #[test]
    fn funnel_distinguishes_zero_from_missing_denominators() {
        let funnel =
            |values: &[i32]| calculate(json!({"operation":"funnel","values":values})).unwrap();
        let all = funnel(&[0, 0]);
        assert_eq!(all["undefined"], true);
        assert_eq!(all["partiallyUndefined"], false);
        assert_eq!(all["result"]["stepPercent"], json!([null]));
        let mixed = funnel(&[10, 0, 0]);
        assert_eq!(mixed["undefined"], false);
        assert_eq!(mixed["partiallyUndefined"], true);
        assert_eq!(mixed["result"]["overallPercent"], "0");
        assert_eq!(mixed["result"]["stepPercent"], json!(["0", null]));
        assert_eq!(funnel(&[10, 0])["partiallyUndefined"], false);
    }
    #[test]
    fn accepts_exact_integers_but_never_rounds_json_fractions() {
        assert_eq!(
            calculate(json!({"operation":"sum","values":[1,2,-1]})).unwrap()["result"],
            "2"
        );
        assert!(calculate(json!({"operation":"sum","values":[1.23]})).is_err());
        assert!(calculate(json!({"operation":"write","values":[1]})).is_err());
    }
    #[test]
    fn batch_preserves_order_and_errors() {
        let one = json!({"operation":"divide","values":["23000","3"]});
        let two = json!({"operation":"divide","values":["1","0"]});
        let values = calculate(json!({"batch":[one,two,one]})).unwrap();
        assert_eq!(values["results"][0]["result"], "7666.67");
        assert_eq!(values["results"][1]["undefined"], true);
        assert_eq!(values["results"][0], values["results"][2]);
        assert!(calculate(json!({"batch":[one,{}]}))
            .unwrap_err()
            .contains("第 2 项"));
        assert!(calculate(json!({"batch":[]})).is_err());
        assert!(calculate(json!({"batch":[one],"values":[]})).is_err());
        assert!(calculate(json!({"batch":vec![one;65]})).is_err());
    }
    #[test]
    fn business_checks() {
        let calc =
            |op: &str, values: &[&str]| calculate(json!({"operation":op,"values":values})).unwrap();
        assert_eq!(
            calc("funnel", &["4", "3", "1"])["result"]["overallPercent"],
            "25"
        );
        assert!(calculate(json!({"operation":"funnel","values":["1","3","4"]})).is_err());
        assert_eq!(calc("difference", &["36", "34"])["result"], "2");
        assert_eq!(calc("margin", &["8000", "5000"])["result"], "37.5");
        assert_eq!(
            calc("average", &["10000", "8000", "5000"])["result"],
            "7666.67"
        );
        assert!(calc("growth", &["2", "0"])["result"].is_null());
        assert_eq!(calc("sum", &["-1.005"])["result"], "-1.01");
        assert_eq!(
            calc("overlap", &["09:00", "11:00", "10:00", "10:30"])["minutes"],
            30
        );
        assert_eq!(
            calc("days_between", &["2024-02-28", "2024-03-01"])["days"],
            2
        );
        assert_eq!(calc("unique", &["甲", "甲", "乙"])["count"], 2);
        assert_eq!(
            calculate(json!({"operation":"group_sum","values":["0.1","0.2"],"labels":["A","A"]}))
                .unwrap()["result"][0]["sum"],
            "0.3"
        );
    }
}
