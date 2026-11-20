import React, { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Refine, useList } from '@refinedev/core';

function Posts() {
  const list = useList({
    resource: 'posts',
    queryOptions: { retry: false, refetchOnWindowFocus: false },
  });
  const posts = list.result?.data ?? list.data?.data ?? [];
  return <h1>{posts.length ? posts.map(post => post.title).join(', ') : 'Loading'}</h1>;
}

let span = 0;
const provider = {
  getApiUrl: () => location.origin,
  async getList() {
    const headers = {};
    if (document.body.dataset.tracing === 'traced') {
      const spanId = (++span).toString(16).padStart(16, '0');
      headers.traceparent = '00-0123456789abcdef0123456789abcdef-' + spanId + '-01';
    }
    const response = await fetch('/api/posts', { cache: 'no-store', headers });
    const data = await response.json();
    return { data, total: data.length };
  },
};

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <Refine resources={[{ name: 'posts' }]} dataProvider={provider} options={{ disableTelemetry: true }}>
      <Posts />
    </Refine>
  </StrictMode>
);
