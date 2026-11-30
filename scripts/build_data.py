#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
数据整理脚本：把两份原始数据合并成动画用的 src/data.js

原始数据（均在 data/ 目录）：
  1. owid-energy.csv     —— Our World in Data 能源数据集，取 electricity_generation 列（单位 TWh，太瓦时）
                            原始来源：Ember、Energy Institute《世界能源统计年鉴》
  2. steel_data.json      —— OWID 指标 1131156「粗钢产量」（单位 吨），
     steel_meta.json         原始来源：USGS 矿产品摘要 / USGS 历史统计 / 英国地质调查局 BGS
  3. worldsteel_2020_2025.json —— 世界钢铁协会（worldsteel）年鉴的粗钢产量（单位 百万吨）
                            为什么要它：OWID 的 USGS 序列只到 2024 年，且 2020 年起是取整概数
                            （如中国 2024 记 990，worldsteel 为 1005.1），和 2025 年数据拼接会算错涨跌。
                            所以钢铁 2020 年起整段换成 worldsteel 同一口径；2019 年及以前沿用 USGS / BGS 原序列。

输出：src/data.js，内容形如
  window.DATASET = { years:[...], countries:[...], steel:{国家:[...]}, power:{国家:[...]}, world:{...} }

用法：python3 scripts/build_data.py   （在项目根目录执行）
"""
import csv
import json
from pathlib import Path

# 项目根目录 = 本脚本所在目录的上一级
projectRoot = Path(__file__).resolve().parent.parent
dataDir = projectRoot / "data"
outFile = projectRoot / "src" / "data.js"

# 时间轴：俄罗斯钢铁数据 1992 年才独立统计，故从 1992 开始；
# 钢铁（worldsteel 年鉴 2026 版）和发电（OWID）都有 2025 年全年数据，2026 年还没过完故不纳入
startYear, endYear = 1992, 2025
# 钢铁从这一年起改用 worldsteel 数据（含这一年）
worldsteelFromYear = 2020
yearList = list(range(startYear, endYear + 1))

# 参与对比的 8 个国家：OWID 英文名 → 显示用中文名、国旗、主题色
countryConfig = [
    {"key": "China",         "name": "中国", "flag": "🇨🇳", "color": "#ff3b30"},
    {"key": "United States", "name": "美国", "flag": "🇺🇸", "color": "#4f8cff"},
    {"key": "India",         "name": "印度", "flag": "🇮🇳", "color": "#ff9f0a"},
    {"key": "Japan",         "name": "日本", "flag": "🇯🇵", "color": "#e6e6f0"},
    {"key": "Russia",        "name": "俄罗斯", "flag": "🇷🇺", "color": "#5ac8fa"},
    {"key": "South Korea",   "name": "韩国", "flag": "🇰🇷", "color": "#bf5af2"},
    {"key": "Germany",       "name": "德国", "flag": "🇩🇪", "color": "#ffd60a"},
    {"key": "Brazil",        "name": "巴西", "flag": "🇧🇷", "color": "#30d158"},
]
countryKeys = [c["key"] for c in countryConfig]


def loadPowerData():
    """读取 OWID 能源 CSV，返回 {国家: {年份: 发电量TWh}}，额外包含 World（全球）"""
    result = {k: {} for k in countryKeys + ["World"]}
    with open(dataDir / "owid-energy.csv", newline="", encoding="utf-8") as f:
        for row in csv.DictReader(f):
            country = row["country"]
            if country not in result:
                continue
            value = row["electricity_generation"]
            if value:  # 空字符串表示缺失
                result[country][int(row["year"])] = float(value)
    return result


def loadSteelData():
    """读取 OWID 钢铁指标 JSON，返回 {国家: {年份: 粗钢产量(百万吨)}}，额外包含 World"""
    meta = json.loads((dataDir / "steel_meta.json").read_text(encoding="utf-8"))
    data = json.loads((dataDir / "steel_data.json").read_text(encoding="utf-8"))
    # 元数据里给出 实体ID → 国家名 的映射
    idToName = {e["id"]: e["name"] for e in meta["dimensions"]["entities"]["values"]}
    result = {k: {} for k in countryKeys + ["World"]}
    for year, value, entityId in zip(data["years"], data["values"], data["entities"]):
        name = idToName.get(entityId)
        if name in result:
            result[name][year] = value / 1e6  # 吨 → 百万吨（Mt）
    return result


def applyWorldsteel(steel):
    """用 worldsteel 数据覆盖钢铁序列中 worldsteelFromYear 年及以后的部分（原地修改并返回）"""
    ws = json.loads((dataDir / "worldsteel_2020_2025.json").read_text(encoding="utf-8"))
    for key in countryKeys:
        for yearText, value in ws["countries"][key].items():
            if int(yearText) >= worldsteelFromYear:
                steel[key][int(yearText)] = value
    for yearText, value in ws["world"].items():
        if int(yearText) >= worldsteelFromYear:
            steel["World"][int(yearText)] = value
    return steel


def pickSeries(seriesByYear, label):
    """按时间轴取出一条序列；缺任何一年都直接报错，避免静默填充假数据"""
    missing = [y for y in yearList if y not in seriesByYear]
    if missing:
        raise ValueError(f"{label} 缺少年份数据: {missing}")
    return [round(seriesByYear[y], 2) for y in yearList]


def main():
    power = loadPowerData()
    steel = applyWorldsteel(loadSteelData())

    dataset = {
        "years": yearList,
        "countries": countryConfig,
        "steel": {k: pickSeries(steel[k], f"钢铁/{k}") for k in countryKeys},
        "power": {k: pickSeries(power[k], f"发电/{k}") for k in countryKeys},
        "world": {
            "steel": pickSeries(steel["World"], "钢铁/World"),
            "power": pickSeries(power["World"], "发电/World"),
        },
        "units": {"steel": "百万吨", "power": "太瓦时"},
        "sources": {
            "steel": "1992—2019 年：USGS / BGS（经 Our World in Data 整理）；2020—2025 年：世界钢铁协会 worldsteel《World Steel in Figures》",
            "power": "Ember / Energy Institute 世界能源统计年鉴（经 Our World in Data 整理）",
        },
    }

    outFile.parent.mkdir(parents=True, exist_ok=True)
    outFile.write_text(
        "// 本文件由 scripts/build_data.py 自动生成，请勿手改\n"
        "export const DATASET = " + json.dumps(dataset, ensure_ascii=False) + ";\n",
        encoding="utf-8",
    )
    print(f"已写出 {outFile}，年份 {startYear}-{endYear}，国家 {len(countryKeys)} 个")


if __name__ == "__main__":
    main()
