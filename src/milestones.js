/**
 * milestones.js —— 里程碑检测 + 数值格式化（纯逻辑，不依赖画面，可直接用 node 测试）
 *
 * 里程碑全部从数据里"算"出来，而不是手写年份，保证与数据一致：
 *   - surpass   : 中国在某指标上超过某个国家
 *   - top       : 中国在某指标上成为 8 国第一
 *   - threshold : 中国某指标突破一个整数关口（如钢产量 5 亿吨）
 *   - sumOthers : 中国某指标超过其余 7 国之和
 */

/** 各指标的中文名和"整数关口"（单位与数据一致：钢=百万吨，电=太瓦时） */
export const METRIC_INFO = {
  steel: { label: '粗钢产量', thresholds: [500, 1000] },
  power: { label: '发电量', thresholds: [5000, 10000] },
};

/**
 * 钢产量格式化：数据单位是"百万吨"
 *   990  → "9.90 亿吨"
 *   81   → "8100 万吨"
 */
export function formatSteel(millionTonnes) {
  if (millionTonnes >= 100) return `${(millionTonnes / 100).toFixed(2)} 亿吨`;
  return `${Math.round(millionTonnes * 100)} 万吨`;
}

/**
 * 发电量格式化：数据单位是"太瓦时(TWh)"，1 TWh = 10 亿千瓦时 = 10 亿度
 *   10087 → "10.09 万亿度"
 *   625   → "6254 亿度"
 */
export function formatPower(terawattHours) {
  if (terawattHours >= 1000) return `${(terawattHours / 1000).toFixed(2)} 万亿度`;
  return `${Math.round(terawattHours * 10)} 亿度`;
}

/** 按指标选择格式化函数 */
export function formatMetric(metricKey, value) {
  return metricKey === 'steel' ? formatSteel(value) : formatPower(value);
}

/** 关口数值的中文写法（用于提示文案） */
function formatThreshold(metricKey, value) {
  if (metricKey === 'steel') return `${value / 100} 亿吨`; // 百万吨 → 亿吨
  return `${value / 1000} 万亿度`;
}

/**
 * 计算某一年某指标下中国的名次（0 = 第一）
 */
function getChinaRank(dataset, metricKey, yearIndex) {
  const chinaValue = dataset[metricKey].China[yearIndex];
  return dataset.countries.filter((c) => dataset[metricKey][c.key][yearIndex] > chinaValue).length;
}

/**
 * 扫描全部年份，生成里程碑列表
 * @returns {Array<{yearIndex:number, year:number, metric:string, type:string, text:string, rival?:string}>}
 */
export function detectMilestones(dataset) {
  const milestones = [];
  const { years, countries } = dataset;

  for (const metricKey of Object.keys(METRIC_INFO)) {
    const { label, thresholds } = METRIC_INFO[metricKey];
    const series = dataset[metricKey];
    let hasPassedSumOthers = false;

    for (let i = 1; i < years.length; i++) {
      const year = years[i];
      const chinaNow = series.China[i];
      const chinaPrev = series.China[i - 1];

      // 1) 超越：上一年中国 ≤ 对手，这一年中国 > 对手
      const overtaken = countries.filter(
        (c) => c.key !== 'China' && chinaPrev <= series[c.key][i - 1] && chinaNow > series[c.key][i],
      );
      const becameTop = overtaken.length > 0 && getChinaRank(dataset, metricKey, i) === 0;
      overtaken.forEach((rival) => {
        const isFinalOvertake = becameTop && rival === overtaken[overtaken.length - 1];
        milestones.push({
          yearIndex: i,
          year,
          metric: metricKey,
          type: isFinalOvertake ? 'top' : 'surpass',
          rival: rival.name,
          text: isFinalOvertake
            ? `🏆 ${year} 年，中国${label}超越${rival.name}，跃居世界第一`
            : `⚡ ${year} 年，中国${label}超越${rival.name}`,
        });
      });

      // 2) 突破整数关口
      thresholds.forEach((threshold) => {
        if (chinaPrev < threshold && chinaNow >= threshold) {
          milestones.push({
            yearIndex: i,
            year,
            metric: metricKey,
            type: 'threshold',
            text: `🔥 ${year} 年，中国${label}突破 ${formatThreshold(metricKey, threshold)}`,
          });
        }
      });

      // 3) 超过其余 7 国之和（只记录第一次）
      const othersSum = countries
        .filter((c) => c.key !== 'China')
        .reduce((sum, c) => sum + series[c.key][i], 0);
      if (!hasPassedSumOthers && chinaNow > othersSum) {
        hasPassedSumOthers = true;
        milestones.push({
          yearIndex: i,
          year,
          metric: metricKey,
          type: 'sumOthers',
          text: `🌏 ${year} 年，中国${label}超过其余 7 国之和`,
        });
      }
    }
  }

  // 按年份排序；同一年里"登顶/关口/总和"排在"超越"之后，作为压轴
  const typeOrder = { surpass: 0, threshold: 1, sumOthers: 2, top: 3 };
  return milestones.sort((a, b) => a.yearIndex - b.yearIndex || typeOrder[a.type] - typeOrder[b.type]);
}
