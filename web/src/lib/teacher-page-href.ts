export function teacherPageHref(teacher: { slug?: string; institute_legacy_id?: string } | undefined): string | null {
  return teacher?.institute_legacy_id && teacher.slug
    ? `/${teacher.institute_legacy_id}/prepodavatel/${teacher.slug}`
    : null;
}
