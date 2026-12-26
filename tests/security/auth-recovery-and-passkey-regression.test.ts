      // Express parity: concurrent requests must revoke and audit one expired session only.
      // The request that observes the row reports SESSION_IDLE_EXPIRED; a racing request
      // that arrives after deletion correctly receives the generic UNAUTHORIZED response.
      db.prepare("UPDATE sessions SET last_activity_at = datetime('now', '-2 hours')").run();
      const expressIdleResponses = await Promise.all([
        fetch(`${baseUrl}/api/v1/merchants/dashboard`, { headers: { Cookie: expressCookie } }),
        fetch(`${baseUrl}/api/v1/merchants/dashboard`, { headers: { Cookie: expressCookie } }),
      ]);
      const expressIdleErrors = await Promise.all(
        expressIdleResponses.map(async (response) => {
          expect(response.status).toBe(401);
          return ((await response.json()) as { error: string }).error;
        })
      );
      expect(expressIdleErrors).toContain('SESSION_IDLE_EXPIRED');
      expect(expressIdleErrors.every((error) => ['SESSION_IDLE_EXPIRED', 'UNAUTHORIZED'].includes(error))).toBe(true);
      const expressUser = db.prepare('SELECT id FROM users WHERE email = ?').get('session-reg-express@example.com') as { id: string };
      const expressExpiryAuditCount = db
        .prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE actor_user_id = ? AND action = 'SESSION_IDLE_EXPIRED'")
        .get(expressUser.id) as { count: number };
      expect(expressExpiryAuditCount.count).toBe(1);