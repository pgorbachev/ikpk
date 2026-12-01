export function nextOrganizationSectionAnchor(current: string[], reserved: string[]): string {
  const used = new Set([...current, ...reserved].map((anchor) => anchor.toLocaleLowerCase('en-US')));
  let index = 1;
  while (used.has(`new-section-${index}`)) index += 1;
  return `new-section-${index}`;
}
