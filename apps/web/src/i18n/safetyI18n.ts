import type { SafetyDomain, SafetyIssue } from '@open-wayline/core';
import type { Locale } from './index';

export interface LocalizedSafetyIssue {
  domainLabel: string;
  title: string;
  message: string;
}

const ZH_DOMAIN_LABELS: Record<SafetyDomain, string> = {
  ALTITUDE_LIMIT: '限高校验',
  TERRAIN_CLEARANCE: '地形净空',
  SHUTTER_MOTION_BLUR: '运动模糊',
  GIMBAL_LIMIT: '云台限位',
  NFZ_CONFLICT: '禁飞区冲突',
  BATTERY_ENDURANCE: '续航校验',
};

const EN_DOMAIN_LABELS: Record<SafetyDomain, string> = {
  ALTITUDE_LIMIT: 'Altitude Limit',
  TERRAIN_CLEARANCE: 'Terrain Clearance',
  SHUTTER_MOTION_BLUR: 'Motion Blur',
  GIMBAL_LIMIT: 'Gimbal Limit',
  NFZ_CONFLICT: 'NFZ Conflict',
  BATTERY_ENDURANCE: 'Battery Endurance',
};

function fmtNum(val: number | undefined, digits = 1): string {
  if (val === undefined || !Number.isFinite(val)) return '--';
  return val.toFixed(digits);
}

/**
 * Formats core SafetyIssue diagnostics cleanly in both English and Chinese
 * so zero untranslated English diagnostic titles/messages leak in 中文 mode.
 */
export function localizeSafetyIssue(
  issue: SafetyIssue,
  loc: Locale,
): LocalizedSafetyIssue {
  if (loc === 'en') {
    return {
      domainLabel: EN_DOMAIN_LABELS[issue.domain] ?? issue.domain,
      title: issue.title,
      message: issue.message,
    };
  }

  const domainLabel = ZH_DOMAIN_LABELS[issue.domain] ?? issue.domain;
  const wpText =
    typeof issue.waypointIndex === 'number' ? `航点 #${issue.waypointIndex + 1}` : '当前航线';
  const actual = fmtNum(issue.actualValue);
  const limit = fmtNum(issue.limitValue);
  const unit = issue.unit ?? '';

  switch (issue.domain) {
    case 'ALTITUDE_LIMIT':
      return {
        domainLabel,
        title: `${wpText}超过安全限高`,
        message: `${wpText}高度 ${actual}${unit || 'm'} 超过允许上限 ${limit}${unit || 'm'}。`,
      };
    case 'TERRAIN_CLEARANCE':
      return {
        domainLabel,
        title:
          issue.severity === 'error'
            ? `${wpText}地形净空不足（碰撞风险）`
            : `${wpText}离地高度偏低警告`,
        message: `${wpText}最小离地净空仅 ${actual}${unit || 'm'}，低于安全阈值 ${limit}${unit || 'm'}。`,
      };
    case 'SHUTTER_MOTION_BLUR':
      return {
        domainLabel,
        title: `运动模糊风险（${actual} 像素）`,
        message: `当前巡航速度下像移约 ${actual} 像素，建议降低飞行速度或提高快门速度（阈值 ≤ ${limit} 像素）。`,
      };
    case 'GIMBAL_LIMIT':
      return {
        domainLabel,
        title: `${wpText}云台俯仰角超限`,
        message: `${wpText}云台设定角 ${actual}° 超出当前负载硬件限位范围（限制 ${limit}°）。`,
      };
    case 'NFZ_CONFLICT': {
      const zoneMatch = issue.title.match(/:\s*(.+)$/) ?? issue.message.match(/"([^"]+)"/);
      const zoneName = zoneMatch?.[1] ?? '禁飞区';
      const isLeg = issue.code.toLowerCase().includes('leg') || issue.title.toLowerCase().includes('leg');
      return {
        domainLabel,
        title: isLeg ? `航段穿越禁飞区：${zoneName}` : `${wpText}落入禁飞区：${zoneName}`,
        message: isLeg
          ? `从 ${wpText} 出发的航段与禁飞区「${zoneName}」空间冲突，请调整航线绕飞。`
          : `${wpText}位于禁飞区「${zoneName}」范围内，禁止起飞执行。`,
      };
    }
    case 'BATTERY_ENDURANCE':
      return {
        domainLabel,
        title: `单块电池续航不足（需多架次续飞）`,
        message: `预计耗电约 ${actual}%（单块可用上限 ${limit}%），建议按断点分段换电续飞。`,
      };
    default:
      return { domainLabel, title: issue.title, message: issue.message };
  }
}
