import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SyncCatalog } from '@/app/(app)/admin/catalog/sync-catalog';
import { ApiError, fetchJson } from '@/lib/api/fetch-json';

const mocks = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock('next-intl', () => ({
  useLocale: () => 'en',
  useTranslations: () => (key: string) => key,
}));
vi.mock('@/hooks/use-toast', () => ({
  useToast: () => ({ toast: mocks.toast }),
}));
vi.mock('@/lib/api/fetch-json', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/fetch-json')>()),
  fetchJson: vi.fn(),
}));

const groupId = '20251224_093000';
const successAt = '2026-11-05T10:00:00Z';
const source = {
  sourceKey: 'metadata',
  status: 'ERROR',
  syncedAt: '2026-11-06T10:00:00Z',
  lastSuccessfulAt: successAt,
  lastError: 'Invalid metadata catalog CSV: MissingQuotes',
  rowCount: 12,
};
function client() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}
function renderCard(queryClient = client()) {
  return render(
    <QueryClientProvider client={queryClient}>
      <SyncCatalog catalogId={groupId} />
    </QueryClientProvider>,
  );
}

describe('catalog synchronization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetchJson).mockResolvedValue({ groupId, sources: [source] });
  });

  it('shows the last successful timestamp and failed source cause to a system administrator', async () => {
    const { container } = renderCard();
    expect(await screen.findByText(source.lastError)).toBeInTheDocument();
    expect(screen.getByText('metadata: ERROR')).toBeInTheDocument();
    expect(container.querySelector('time')).toHaveAttribute(
      'datetime',
      successAt,
    );
    expect(
      screen.getByRole('button', { name: 'sync' }),
    ).toBeInTheDocument();
  });

  it('shows an explicit empty state before the first sync', async () => {
    vi.mocked(fetchJson).mockResolvedValue({ groupId, sources: [] });
    renderCard();
    expect(await screen.findByText('notRun')).toBeInTheDocument();
  });

  it('does not invent a last-success timestamp for an older failure', async () => {
    vi.mocked(fetchJson).mockResolvedValue({ groupId, sources: [{ ...source, lastSuccessfulAt: null }] });
    const { container } = renderCard();
    expect(await screen.findByText('lastSuccess: unknown')).toBeInTheDocument();
    expect(container.querySelector('time')).toBeNull();
  });

  it('hides cached source errors after authorization fails on refresh', async () => {
    const queryClient = client();
    queryClient.setQueryData(['catalog-sync-status', groupId], {
      groupId,
      sources: [source],
    });
    vi.mocked(fetchJson).mockRejectedValue(new ApiError('Unauthorized', 403));
    renderCard(queryClient);
    expect(await screen.findByRole('alert')).toHaveTextContent('loadError');
    expect(screen.queryByText(source.lastError)).not.toBeInTheDocument();
  });

  it('refreshes status after a failed manual sync and retains its actual error toast', async () => {
    let failed = false;
    vi.mocked(fetchJson).mockImplementation(async (input, init) => {
      if (
        String(input) === '/api/admin/catalog-sync' &&
        init?.method === 'POST'
      ) {
        failed = true;
        throw new Error(source.lastError);
      }
      if (String(input).startsWith('/api/admin/catalog-sync?'))
        return { groupId, sources: failed ? [source] : [] };
      throw new Error(`Unexpected request ${input}`);
    });
    renderCard();
    await screen.findByText('notRun');
    await userEvent.click(
      screen.getByRole('button', { name: 'sync' }),
    );
    expect(await screen.findByText(source.lastError)).toBeInTheDocument();
    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith(
        expect.objectContaining({ description: source.lastError }),
      ),
    );
  });
});
