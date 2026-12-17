
import { fetchUrl } from './extractor.mjs';

const REANIME_SITE = 'https://reanime.to';

const TOP_PERIODS = ['day', 'week', 'month'];

async function requestJson(path) {
  const response = await fetchUrl(`${REANIME_SITE}${path}`, {
    headers: {
      Referer: `${REANIME_SITE}/`,
    },
  });

  if (response.status >= 400) {
    throw new Error(
      `ReAnime discovery request failed: ${response.status}`
    );
  }

  return response.json();
}

// Get top anime by daily, weekly, or monthly ranking.
export async function getTopAnime(period = 'week', limit = 20) {
  const safePeriod = TOP_PERIODS.includes(period) ? period : 'week';
  const safeLimit = Math.min(
    50,
    Math.max(1, Number(limit) || 20)
  );

  return requestJson(
    `/api/v1/top/anime?period=${safePeriod}&limit=${safeLimit}`
  );
}

// Get recently aired anime.
export async function getLatestAired(limit = 20) {
  const safeLimit = Math.min(
    50,
    Math.max(1, Number(limit) || 20)
  );

  return requestJson(
    `/api/v1/home/latest-aired?limit=${safeLimit}`
  );
}

// Get popular anime, with pagination support.
export async function getPopularAnime(limit = 20, offset = 0) {
  const safeLimit = Math.min(
    50,
    Math.max(1, Number(limit) || 20)
  );

  const safeOffset = Math.max(
    0,
    Number.isSafeInteger(Number(offset)) ? Number(offset) : 0
  );

  return requestJson(
    `/api/v1/search?sort=popularity_desc&limit=${safeLimit}&offset=${safeOffset}`
  );
}
