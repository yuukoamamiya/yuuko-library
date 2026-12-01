/** Site-relative paths for the generated collection pages. Segments are URL-encoded. */
const segment = (value: string) => encodeURIComponent(value);

export const bookPath = (id: string) => `/books/${segment(id)}/`;
export const categoryPath = (id: string) => `/categories/${segment(id)}/`;
export const tagPath = (tag: string) => `/tags/${segment(tag)}/`;
export const authorPath = (id: string) => `/authors/${segment(id)}/`;
