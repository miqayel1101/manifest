export function slugify(input: string, maxLength = 50): string {
  const slug = input
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug) return "release";
  return slug.length <= maxLength ? slug : slug.slice(0, maxLength).replace(/-+$/, "");
}
