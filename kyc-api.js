window.NexusKycApi = {
  async request(path, { accessToken, method = 'GET', body } = {}) {
    const baseUrl = String(window.NEXUS_KYC_API_URL || '').replace(/\/+$/, '');
    if (!baseUrl || baseUrl.includes('YOUR_RENDER_API_URL')) {
      throw new Error('The KYC API URL has not been configured.');
    }
    const headers = { Accept: 'application/json' };
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || `KYC API request failed (${response.status}).`);
    return payload;
  }
};
