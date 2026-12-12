window.NexusAdminApi = {
  async request(path, { accessToken, method = 'GET', body } = {}) {
    const baseUrl = String(window.NEXUS_ADMIN_API_URL || '').replace(/\/+$/, '');
    if (!baseUrl || baseUrl.includes('YOUR_RENDER_API_URL')) throw new Error('The admin API URL has not been configured.');
    const headers = { Accept: 'application/json', Authorization: `Bearer ${accessToken}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || `Admin API request failed (${response.status}).`);
    return payload;
  }
};
