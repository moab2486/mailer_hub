import { z } from "zod";
import { ContactVerificationStatus, Prisma } from "../generated/client/client.js";

export const campaignSegmentSchema = z.object({
  search: z.string().trim().min(1).max(255).optional(),
  verificationStatus: z.nativeEnum(ContactVerificationStatus).optional(),
  customFieldKey: z.string().trim().min(1).max(80).regex(/^[a-zA-Z][a-zA-Z0-9_]*$/).optional(),
  customFieldValue: z.string().max(500).optional(),
}).strict()
  .refine(
    ({ customFieldKey, customFieldValue }) => Boolean(customFieldKey) === (customFieldValue !== undefined),
    "Custom field key and value must be provided together",
  )
  .refine(
    ({ search, verificationStatus, customFieldKey }) =>
      Boolean(search || verificationStatus || customFieldKey),
    "Choose at least one segment filter",
  );

export type CampaignSegment = z.infer<typeof campaignSegmentSchema>;

export function parseCampaignSegment(value: Prisma.JsonValue | null): CampaignSegment | null {
  if (value === null) return null;
  const parsed = campaignSegmentSchema.safeParse(value);
  if (!parsed.success) throw new Error("Campaign contains an invalid saved segment filter");
  return parsed.data;
}

export function buildCampaignAudienceWhere(
  organizationId: string,
  listIds: string[],
  segment: CampaignSegment | null,
  afterId?: string | null,
): Prisma.ContactWhereInput {
  if (listIds.length === 0 && !segment) {
    throw new Error("Campaign must target a mailing list or a contact segment");
  }
  return {
    organizationId,
    ...(afterId ? { id: { gt: afterId } } : {}),
    ...(listIds.length > 0
      ? { listMemberships: { some: { listId: { in: listIds } } } }
      : {
          ...(segment!.search
            ? {
                OR: [
                  { email: { contains: segment!.search, mode: "insensitive" } },
                  { firstName: { contains: segment!.search, mode: "insensitive" } },
                  { lastName: { contains: segment!.search, mode: "insensitive" } },
                ],
              }
            : {}),
          ...(segment!.verificationStatus ? { verificationStatus: segment!.verificationStatus } : {}),
          ...(segment!.customFieldKey
            ? {
                customFields: {
                  path: [segment!.customFieldKey],
                  equals: segment!.customFieldValue,
                },
              }
            : {}),
        }),
  };
}

export function campaignAudienceSqlWhere(
  organizationId: string,
  listIds: string[],
  segment: CampaignSegment | null,
): Prisma.Sql {
  const filters: Prisma.Sql[] = [Prisma.sql`c."organizationId" = ${organizationId}::uuid`];
  if (listIds.length > 0) {
    filters.push(Prisma.sql`
      EXISTS (
        SELECT 1
        FROM "ContactListMember" AS clm
        WHERE clm."contactId" = c."id"
          AND clm."listId" IN (${Prisma.join(listIds.map((id) => Prisma.sql`${id}::uuid`))})
      )
    `);
  } else if (segment) {
    if (segment.search) {
      const search = `%${segment.search}%`;
      filters.push(Prisma.sql`(
        c."email" ILIKE ${search}
        OR c."firstName" ILIKE ${search}
        OR c."lastName" ILIKE ${search}
      )`);
    }
    if (segment.verificationStatus) {
      filters.push(Prisma.sql`c."verificationStatus" = ${segment.verificationStatus}::"ContactVerificationStatus"`);
    }
    if (segment.customFieldKey) {
      filters.push(Prisma.sql`c."customFields" ->> ${segment.customFieldKey} = ${segment.customFieldValue}`);
    }
  } else {
    throw new Error("Campaign must target a mailing list or a contact segment");
  }
  return Prisma.join(filters, " AND ");
}
