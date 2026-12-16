import type { CollectionEntry } from 'astro:content';

export type BlogPost = CollectionEntry<'blog'>;

export function isPublished(post: BlogPost, now = new Date()): boolean {
	return post.data.pubDate.valueOf() <= now.valueOf();
}

export function isArchivedPost(tags?: string[]): boolean {
	return Boolean(tags?.some((tag) => tag.toLowerCase() === 'archived'));
}
