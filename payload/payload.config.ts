import { buildConfig } from 'payload/config';
import path from 'path';
import { Users } from './collections/Users';
import { Pages } from './collections/Pages';
import { MainMenu } from './globals/MainMenu';
import { cloudStorage } from '@payloadcms/plugin-cloud-storage';
import { gcsAdapter } from '@payloadcms/plugin-cloud-storage/gcs';
import type { Adapter } from '@payloadcms/plugin-cloud-storage/dist/types';
import { Media } from './collections/Media';
import nestedDocs from "@payloadcms/plugin-nested-docs";

/**
 * Zdjęcia leżą w publicznym kubełku Google Cloud Storage (projekt dorabiaj).
 * Na Cloud Run wgrywanie działa bez kluczy: z konta serwisowego usługi.
 */
const KUBELEK = process.env.NEXT_PUBLIC_GCS_BUCKET || 'lizner-media';

const gcs = gcsAdapter({ options: {}, bucket: KUBELEK });

const adapter: Adapter = (args) => ({
  ...gcs(args),
  // Adres składamy sami: podstrony Next.js dostają atrapę @google-cloud/storage
  // (alias w webpacku wtyczki), a na niej wbudowane generateURL się wywraca.
  generateURL: ({ filename, prefix = '' }) =>
    `https://storage.googleapis.com/${KUBELEK}/${path.posix.join(prefix, filename)}`,
});

const slugify = (str:string) => str
  .replaceAll(' > ', '/')
  .replaceAll(' ', '-')
  .toLowerCase()
  .trim();

export default buildConfig({
  collections: [
    Pages,
    Users,
    Media
  ],
  globals: [
    MainMenu,
  ],
  typescript: {
    outputFile: path.resolve(__dirname, '../payload-types.ts'),
  },
  graphQL: {
    schemaOutputFile: path.resolve(__dirname, 'generated-schema.graphql'),
  },
  plugins: [
    cloudStorage({
      collections: {
        'media': {
          adapter,
          disablePayloadAccessControl: true,
        }
      },
    }),
    nestedDocs({
      collections: ['pages'],
      generateLabel: (_, doc:any) => doc.title,
      generateURL: (docs) => docs.reduce((url, doc) => slugify(`${url}/${doc.slug}`).toLowerCase(), ''),
    }),
  ],
});
