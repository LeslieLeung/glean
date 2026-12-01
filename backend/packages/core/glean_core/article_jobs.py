"""Shared queue identity for public article completion."""

from arq.connections import ArqRedis
from arq.jobs import Job, JobStatus

ARTICLE_RESULT_SECONDS = 900


async def queue_public_article(redis: ArqRedis, entry_id: str) -> bool:
    """Queue one job per entry and report whether the reader should poll."""
    job_id = f"fetch_public_article:{entry_id}"
    job = await redis.enqueue_job("fetch_public_article", entry_id, _job_id=job_id, _expires=180)
    if job is not None:
        return True
    status = await Job(job_id, redis).status()
    return status in (JobStatus.queued, JobStatus.in_progress, JobStatus.deferred)
