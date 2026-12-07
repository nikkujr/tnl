import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { vi } from 'vitest';
import { BusinessApi } from '../../core/business-api.service';
import { AuditLogPage } from './audit-log.page';

describe.each([
  ['access-log', 'Access log', 'Signed in'],
  ['audit-log', 'Audit log', 'Created'],
])('%s filters', (log, title, action) => {
  it('applies the form to the correct log and keeps applied filters when loading older entries', async () => {
    const get = vi.fn().mockReturnValue(of({ data: [], nextCursor: 'older' }));
    TestBed.configureTestingModule({
      imports: [AuditLogPage],
      providers: [
        provideRouter([]),
        { provide: BusinessApi, useValue: { get } },
        { provide: ActivatedRoute, useValue: { snapshot: { data: { log } } } },
      ],
    });
    const fixture = TestBed.createComponent(AuditLogPage);
    fixture.detectChanges();
    await fixture.whenStable();
    const page: HTMLElement = fixture.nativeElement;
    expect(page.querySelector('h2')?.textContent).toBe(title);
    expect(get).toHaveBeenLastCalledWith(log, {});

    const values = { from: '2026-12-01', to: '2026-12-07', user: 'Audit Agent', action };
    for (const [name, value] of Object.entries(values)) {
      const input = page.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    page.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    expect(get).toHaveBeenLastCalledWith(log, values);

    fixture.componentInstance.filters.user = 'Unapplied edit';
    fixture.componentInstance.load('older');
    expect(get).toHaveBeenLastCalledWith(log, { ...values, before: 'older' });

    fixture.componentInstance.clearFilters();
    expect(get).toHaveBeenLastCalledWith(log, {});
  });
});
