import { PrismaClient, OrganizationRole } from "../generated/client/client.js";
import { PrismaPg } from "@prisma/adapter-pg";
import bcrypt from "bcryptjs";
import dotenv from "dotenv";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

dotenv.config({ path: resolve(dirname(fileURLToPath(import.meta.url)), "../../../.env") });
const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
});

async function main() {
  if (process.env.NODE_ENV === "production") {
    throw new Error("Development seed data cannot be applied in production");
  }
  const email = "admin@example.com";
  const passwordHash = await bcrypt.hash("ChangeMe123!", 12);
  const user = await prisma.user.upsert({
    where: { email },
    update: { name: "Demo Admin", passwordHash },
    create: { email, name: "Demo Admin", passwordHash },
  });
  const organization = await prisma.organization.upsert({
    where: { slug: "demo-workspace" },
    update: { name: "Demo Workspace" },
    create: { name: "Demo Workspace", slug: "demo-workspace" },
  });
  await prisma.membership.upsert({
    where: { userId_organizationId: { userId: user.id, organizationId: organization.id } },
    update: { role: OrganizationRole.OWNER },
    create: { userId: user.id, organizationId: organization.id, role: OrganizationRole.OWNER },
  });
}

main()
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => prisma.$disconnect());
