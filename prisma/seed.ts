import 'dotenv/config';
import * as argon2 from 'argon2';
import { PrismaClient, Role, UserStatus } from '@prisma/client';
import { SERVICE_CATEGORIES_SEED } from './data/categories.seed-data';
import { LEGAL_DOCUMENTS_SEED } from './data/legal-documents.seed-data';

const prisma = new PrismaClient();

const SINDH = 'Sindh';
const PUNJAB = 'Punjab';
const KP = 'Khyber Pakhtunkhwa';
const BALOCHISTAN = 'Balochistan';

const cities: Array<[string, string]> = [
  ['Karachi', SINDH], ['Hyderabad', SINDH], ['Sukkur', SINDH], ['Larkana', SINDH],
  ['Mirpur Khas', SINDH], ['Nawabshah', SINDH],
  ['Lahore', PUNJAB], ['Faisalabad', PUNJAB], ['Rawalpindi', PUNJAB], ['Multan', PUNJAB],
  ['Gujranwala', PUNJAB], ['Sialkot', PUNJAB], ['Bahawalpur', PUNJAB], ['Sargodha', PUNJAB],
  ['Sahiwal', PUNJAB], ['Gujrat', PUNJAB], ['Sheikhupura', PUNJAB],
  ['Islamabad', 'Islamabad Capital Territory'],
  ['Peshawar', KP], ['Mardan', KP], ['Abbottabad', KP], ['Mingora', KP], ['Kohat', KP],
  ['Quetta', BALOCHISTAN], ['Gwadar', BALOCHISTAN], ['Turbat', BALOCHISTAN],
  ['Muzaffarabad', 'Azad Jammu & Kashmir'], ['Mirpur', 'Azad Jammu & Kashmir'],
  ['Gilgit', 'Gilgit-Baltistan'],
];

async function seedAdmin() {
  const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD;
  if (!email || !password) {
    console.warn('ADMIN_EMAIL / ADMIN_PASSWORD not set: admin seed skipped');
    return;
  }
  if (password.length < 12) throw new Error('ADMIN_PASSWORD must be at least 12 characters');
  if (await prisma.user.findUnique({ where: { email } })) return; // dobara password overwrite nahi

  const now = new Date();
  await prisma.user.create({
    data: {
      email,
      fullName: 'Platform Admin',
      role: Role.ADMIN,
      status: UserStatus.ACTIVE,
      passwordHash: await argon2.hash(password, { type: argon2.argon2id }),
      emailVerifiedAt: now,
      termsAcceptedAt: now,
      termsVersion: 'seed',
      profileCompletedAt: now,
    },
  });
  console.log(`✅ Seeded admin user: ${email}`);
}

async function seedCategories() {
  let parentCount = 0;
  let subcategoryCount = 0;

  for (const cat of SERVICE_CATEGORIES_SEED) {
    const parent = await prisma.serviceCategory.upsert({
      where: { slug: cat.slug },
      update: {
        name: cat.name,
        description: cat.description,
        icon: cat.icon,
        genderScope: cat.genderScope,
        sortOrder: cat.sortOrder,
        parentId: null,
      },
      create: {
        name: cat.name,
        slug: cat.slug,
        description: cat.description,
        icon: cat.icon,
        genderScope: cat.genderScope,
        sortOrder: cat.sortOrder,
        parentId: null,
        isActive: true,
      },
    });
    parentCount++;

    for (const sub of cat.children) {
      await prisma.serviceCategory.upsert({
        where: { slug: sub.slug },
        update: {
          name: sub.name,
          description: sub.description ?? null,
          icon: sub.icon ?? null,
          genderScope: sub.genderScope ?? cat.genderScope,
          sortOrder: sub.sortOrder,
          parentId: parent.id,
        },
        create: {
          name: sub.name,
          slug: sub.slug,
          description: sub.description ?? null,
          icon: sub.icon ?? null,
          genderScope: sub.genderScope ?? cat.genderScope,
          sortOrder: sub.sortOrder,
          parentId: parent.id,
          isActive: true,
        },
      });
      subcategoryCount++;
    }
  }

  console.log(
    `✅ Seeded ${parentCount} parent categories and ${subcategoryCount} subcategories successfully.`,
  );
}

async function seedLegalDocuments() {
  for (const doc of LEGAL_DOCUMENTS_SEED) {
    await prisma.legalDocument.upsert({
      where: { type: doc.type },
      update: {},
      create: {
        type: doc.type,
        slug: doc.slug,
        title: doc.title,
        version: doc.version,
        content: doc.content,
        effectiveDate: doc.effectiveDate,
      },
    });
  }

  console.log(`✅ Seeded ${LEGAL_DOCUMENTS_SEED.length} legal documents (idempotent).`);
}

async function main() {
  for (const [name, province] of cities) {
    await prisma.city.upsert({
      where: { countryCode_name: { countryCode: 'PK', name } },
      update: { province },
      create: { name, province, countryCode: 'PK' },
    });
  }
  console.log(`✅ Seeded ${cities.length} cities successfully.`);
  await seedCategories();
  await seedLegalDocuments();
  await seedAdmin();
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
