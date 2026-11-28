import { serveSeminarStartFixture } from './seminar-start-fixture';
export default async function globalSetup() {
  const fixture = await serveSeminarStartFixture('start-time');
  process.env.IKPK_OCCURRENCE_TIME_FIXTURE = JSON.stringify({ url: fixture.url, detailPaths: fixture.detailPaths });
  return async () => { await fixture.close(); };
}
