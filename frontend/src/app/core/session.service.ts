import { Injectable, computed, inject, signal } from '@angular/core';
import { ApiService, SessionUser } from './api.service';

function restoreSession(): SessionUser | null {
  try {
    const token = sessionStorage.getItem('tnl_access_token');
    const stored = sessionStorage.getItem('tnl_user');
    if (!token || !stored) return null;
    return JSON.parse(stored) as SessionUser;
  } catch {
    return null;
  }
}

@Injectable({ providedIn: 'root' })
export class SessionService {
  private readonly api = inject(ApiService);

  readonly session = signal<SessionUser | null>(restoreSession());
  readonly isAdmin = computed(() => this.session()?.role === 'ADMIN');

  setSession(data: { token: string; user: SessionUser }): void {
    sessionStorage.setItem('tnl_access_token', data.token);
    sessionStorage.setItem('tnl_user', JSON.stringify(data.user));
    this.session.set(data.user);
  }
  logout(userInitiated = false): void {
    const role = this.session()?.role;
    if (role === 'DELIVERY') this.api.logout().subscribe({ error: () => {} });
    else if (userInitiated && (role === 'ADMIN' || role === 'AGENT')) {
      this.api.signOut().subscribe({ error: () => {} });
    }
    sessionStorage.removeItem('tnl_access_token');
    sessionStorage.removeItem('tnl_user');
    this.session.set(null);
  }
}
