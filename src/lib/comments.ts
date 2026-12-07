export const COMMENTS_REPOSITORY = 'yuukoamamiya/yuuko-library-comments';

export function commentIssueTerm(bookId: string): string {
  return `book:${bookId}`;
}

export function commentIssueSearchUrl(issueTerm: string): string {
  return `https://github.com/${COMMENTS_REPOSITORY}/issues?q=${encodeURIComponent(`${issueTerm} in:title`)}`;
}
