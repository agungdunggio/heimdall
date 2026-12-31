import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { stripDeviceSuffix } from '../channels/whatsapp/jid.js';

export const GROUP_JID_REGEX = /^[0-9-]+@g\.us$/;

export const groupRulesSchema = z.object({
  blockViewOnce: z.boolean().default(true),
  blockPtvVideoNote: z.boolean().default(true),
  blockAudioMessages: z.boolean().default(false),
  blockShortVideoWithAudioSec: z.number().int().min(0).max(60).default(0),
  blockAudioStickers: z.boolean().default(true),
  auditUnknownStickers: z.boolean().default(false),
});

export type GroupRulesConfig = z.infer<typeof groupRulesSchema>;

export const DEFAULT_GROUP_RULES: GroupRulesConfig = {
  blockViewOnce: true,
  blockPtvVideoNote: true,
  blockAudioMessages: false,
  blockShortVideoWithAudioSec: 0,
  blockAudioStickers: true,
  auditUnknownStickers: false,
};

export const kickPollConfigSchema = z.object({
  enabled: z.boolean().default(true),
  minReporters: z.number().int().min(1).max(10).default(2),
  adminSingleTrigger: z.boolean().default(true),
  durationSeconds: z.number().int().min(30).max(1800).default(180),
  minTotalVotes: z.number().int().min(1).max(100).default(5),
  maxMessageAgeSeconds: z.number().int().min(60).max(86400).default(900),
  maxKicksPerHour: z.number().int().min(1).max(20).default(3),
  reporterCooldownSeconds: z.number().int().min(0).max(86400).default(900),
  deleteVideoOnKick: z.boolean().default(true),
});

export type KickPollConfig = z.infer<typeof kickPollConfigSchema>;

export const DEFAULT_KICK_POLL_CONFIG: KickPollConfig = {
  enabled: true,
  minReporters: 2,
  adminSingleTrigger: true,
  durationSeconds: 180,
  minTotalVotes: 5,
  maxMessageAgeSeconds: 900,
  maxKicksPerHour: 3,
  reporterCooldownSeconds: 900,
  deleteVideoOnKick: true,
};

export const groupConfigSchema = z.object({
  id: z.string().trim().min(1),
  groupJid: z
    .string()
    .trim()
    .regex(GROUP_JID_REGEX, 'groupJid must be a valid WhatsApp @g.us group JID'),
  displayName: z.string().trim().min(1),
  enabled: z.boolean().default(true),
  dryRun: z.boolean().default(false),
  rules: groupRulesSchema.default(DEFAULT_GROUP_RULES),
  kickPoll: kickPollConfigSchema.default(DEFAULT_KICK_POLL_CONFIG),
  exemptAdmins: z
    .boolean()
    .default(true)
    .refine(
      (v) => v === true,
      'exemptAdmins must remain true to preserve I2 (Admin/Owner Immunity)'
    ),
  exemptSenders: z.array(z.string().trim().min(1)).default([]),
  strikeThreshold: z.number().int().min(1).max(100).default(3),
});

export type GroupConfig = z.infer<typeof groupConfigSchema>;

export const groupsConfigSchema = z.array(groupConfigSchema).superRefine((groups, ctx) => {
  const seenIds = new Set<string>();
  const seenJids = new Set<string>();

  for (let i = 0; i < groups.length; i += 1) {
    const group = groups[i]!;
    const idKey = group.id.toLowerCase();
    const jidKey = stripDeviceSuffix(group.groupJid).toLowerCase();

    if (seenIds.has(idKey)) {
      ctx.addIssue({
        code: 'custom',
        path: [i, 'id'],
        message: `Duplicate group id "${group.id}" in groups config`,
      });
    } else {
      seenIds.add(idKey);
    }

    if (seenJids.has(jidKey)) {
      ctx.addIssue({
        code: 'custom',
        path: [i, 'groupJid'],
        message: `Duplicate groupJid "${group.groupJid}" in groups config`,
      });
    } else {
      seenJids.add(jidKey);
    }
  }
});

export function parseGroupsConfig(raw: unknown): GroupConfig[] {
  return groupsConfigSchema.parse(raw).map((group) => ({
    ...group,
    groupJid: stripDeviceSuffix(group.groupJid),
    exemptSenders: group.exemptSenders.map(stripDeviceSuffix),
  }));
}

export async function loadGroupsConfig(filePath: string): Promise<GroupConfig[]> {
  const content = await readFile(filePath, 'utf8');
  const parsedJson: unknown = JSON.parse(content);
  return parseGroupsConfig(parsedJson);
}
