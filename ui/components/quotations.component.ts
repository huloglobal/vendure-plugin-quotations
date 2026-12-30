// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { Component, OnInit, OnDestroy, ChangeDetectorRef } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { NotificationService } from '@vendure/admin-ui/core';

type Tab = 'quotes' | 'editor' | 'reports' | 'templates' | 'settings';

interface QuoteLine {
    productVariantId?: number | null; sku?: string; description: string;
    /** manufacturer part number shown to the customer instead of the SKU ('' = the catalogue's, if any) */
    partNumber?: string;
    quantity: number; unitPricePence: number; lineDiscountPercent: number;
}

@Component({
    selector: 'ees-quotations',
    standalone: false,
    template: `
        <vdr-page-block>
            <div class="hulo-hero">
                <div class="hulo-hero-logo" aria-hidden="true">
                    <svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg">
                        <rect width="64" height="64" rx="14" fill="#0f1419"/>
                        <rect x="15" y="12" width="34" height="40" rx="4" fill="none" stroke="#fff" stroke-width="2.4"/>
                        <path d="M21 22 h22 M21 29 h22 M21 36 h12" stroke="#fff" stroke-width="2.4" stroke-linecap="round"/>
                        <circle cx="44" cy="44" r="11" fill="#0f1419"/>
                        <path d="M39 44 l3.5 3.5 L50 40" fill="none" stroke="#f59e0b" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>
                    </svg>
                </div>
                <div class="hulo-hero-text">
                    <h2 class="hulo-hero-title">Quotations</h2>
                    <p class="hulo-hero-sub">Build quotes from your catalogue, email a signed accept/decline link, chase automatically, and convert wins to draft orders at the exact quoted total.</p>
                </div>
                <div class="hulo-hero-actions">
                    <button class="gbtn gbtn-hero hulo-help-btn" (click)="helpOpen = !helpOpen" [attr.aria-expanded]="helpOpen"><clr-icon shape="help"></clr-icon> Help</button>
                    <button class="gbtn gbtn-hero" (click)="newQuote()"><clr-icon shape="plus"></clr-icon> New quote</button>
                    <button class="gbtn gbtn-hero" (click)="reloadAll()" [disabled]="loading"><clr-icon shape="refresh"></clr-icon> Refresh</button>
                </div>
            </div>
        </vdr-page-block>

        <!-- Help drawer — collapsed by default: the three steps of a quote. -->
        <vdr-page-block *ngIf="helpOpen">
            <div class="hulo-help-drawer">
                <div class="hulo-help-grid">
                    <div class="hulo-help-card">
                        <div class="hulo-help-num">1</div>
                        <h4>New quote</h4>
                        <p>Pick a customer (or type their details), search your catalogue for the lines — current prices fill in — and add custom lines for services. Discounts, VAT and validity come from your channel defaults.</p>
                    </div>
                    <div class="hulo-help-card">
                        <div class="hulo-help-num">2</div>
                        <h4>Send</h4>
                        <p>The customer gets a branded email with a signed link to accept or decline online. You see when it is opened; an unopened quote is chased once and an expiring one gets a reminder.</p>
                    </div>
                    <div class="hulo-help-card">
                        <div class="hulo-help-num">3</div>
                        <h4>Convert</h4>
                        <p>An accepted quote converts to a Vendure draft order at the exact quoted total — a pricing surcharge reconciles any difference to the catalogue — and you complete it in Orders as usual.</p>
                    </div>
                </div>
                <div class="hulo-help-links">
                    <a href="https://huloglobal.com/vendure-plugins/quotations/" target="_blank">Full docs ↗</a>
                    <a href="https://huloglobal.com/vendure-plugins/quotations/changelog/" target="_blank">Changelog ↗</a>
                    <a href="mailto:support@huloglobal.com">Support</a>
                </div>
            </div>
        </vdr-page-block>

        <!-- 2026-12: security notices (licensed installs), AGPL source link and support (shown to everyone). -->
        <vdr-page-block *ngIf="meta?.update?.security">
            <div class="lic-banner" role="alert" style="border-left:4px solid #c0392b">
                <div>
                    <strong>Security update available</strong>: v{{ meta.update.current }} is affected by
                    <ng-container *ngFor="let a of meta.update.advisories; let last = last"><a *ngIf="a.url" [href]="a.url" target="_blank" rel="noopener">{{ a.id }}</a><span *ngIf="!a.url">{{ a.id }}</span> ({{ a.severity }}, fixed in v{{ a.fixedIn }}): {{ a.summary }}<span *ngIf="!last">; </span></ng-container>.
                    Please update to v{{ meta.update.latest }}.
                </div>
            </div>
        </vdr-page-block>
        <vdr-page-block>
            <div class="hulo-oss-line" style="font-size:12px;opacity:.85;margin:2px 0 6px">
                Free software under the GNU AGPL-3.0:
                <a [href]="meta?.update?.source?.sourceUrl || 'https://github.com/huloglobal/vendure-plugin-quotations'" target="_blank" rel="noopener">source code<span *ngIf="meta?.update?.current"> for v{{ meta.update.current }}</span> ↗</a>.
                If you modify it and let others use it over a network, offer them your modified source.
                <span *ngIf="meta?.update?.licenceRequired">Update and security notices and the one-click updater come with a licence key or an active evaluation.</span>
                Support is for licensed customers: please quote your licence key or order number at
                <a href="https://huloglobal.com/support" target="_blank" rel="noopener">huloglobal.com/support</a>.
            </div>
        </vdr-page-block>
        <vdr-page-block *ngIf="meta?.update?.updateAvailable && !updateDismissed">
            <div class="update-banner">
                <div>
                    <strong>⬆️ Update available</strong> —
                    <!--email_off-->v{{ meta.update.current }} → <strong>v{{ meta.update.latest }}</strong><!--/email_off-->.
                    Run <code class="upd-cmd">npm install &#64;huloglobal/vendure-plugin-quotations&#64;{{ meta.update.latest }}</code> and restart.
                </div>
                <div class="actions">
                    <button class="gbtn gbtn-primary gbtn-sm" *ngIf="meta?.selfUpdate?.allowed" (click)="runSelfUpdate()" [disabled]="updating">{{ updating ? updateProgress : 'Update now' }}</button>
                    <button class="gbtn gbtn-outline gbtn-sm" (click)="copyUpdateCmd()">{{ cmdCopied ? 'Copied ✓' : 'Copy command' }}</button>
                    <a href="https://huloglobal.com/vendure-plugins/quotations/changelog/" target="_blank" class="gbtn gbtn-outline gbtn-sm">What&rsquo;s new ↗</a>
                    <button class="gbtn gbtn-outline gbtn-sm" (click)="updateDismissed = true">Dismiss</button>
                </div>
            </div>
        </vdr-page-block>

        <vdr-page-block *ngIf="meta && meta.licensed">
            <div class="update-banner" style="margin-top:8px">
                <div><strong>✅ Licensed</strong> — {{ licenceLabel() }}</div>
                <div class="actions eval-actions">
                    <ng-container *ngIf="meta.licence && !meta.licence.master && meta.licence.plan !== 'lifetime'">
                        <button class="gbtn gbtn-outline gbtn-sm" (click)="openPortal()" [disabled]="portalOpening">{{ portalOpening ? 'Opening…' : 'Manage billing ↗' }}</button>
                        <button class="gbtn gbtn-primary gbtn-sm" (click)="buyLifetime()" [disabled]="buying">{{ buying ? 'Opening checkout…' : 'Upgrade to lifetime →' }}</button>
                    </ng-container>
                    <span *ngIf="claim?.state === 'pending'" style="font-size:12.5px;font-weight:600">⏳ Waiting for checkout to finish — the licence installs itself. <a (click)="checkClaim(true)" style="cursor:pointer;text-decoration:underline">Check now</a></span>
                    <a href="https://huloglobal.com/vendure-plugins/quotations/" target="_blank" class="gbtn gbtn-outline gbtn-sm">Details ↗</a>
                </div>
            </div>
            <div class="licence-notice" *ngIf="meta.notice?.message">{{ meta.notice.message }}</div>
        </vdr-page-block>
        <vdr-page-block *ngIf="meta && !meta.licensed">
            <div class="update-banner major" *ngIf="meta.tier === 'trial'">
                <div>
                    <strong>⏳ Full-featured evaluation</strong> —
                    <ng-container *ngIf="meta.eval?.daysRemaining != null; else evalNoClock">
                        <strong>{{ meta.eval.daysRemaining }} day{{ meta.eval.daysRemaining === 1 ? '' : 's' }} left</strong> with everything enabled — templates, follow-ups, approval, webhooks, sales reports and deposits included.
                    </ng-container>
                    <ng-template #evalNoClock>everything is enabled — templates, follow-ups, approval, webhooks, sales reports and deposits included.</ng-template>
                    Afterwards the plugin drops to the free tier: quoting, sending, reminders, PDFs and pay links stay free.
                    <div class="premium-line" *ngIf="meta.premiumFeatures?.length">Included now: {{ meta.premiumFeatures.join(' · ') }}</div>
                    <div class="sofar-line" *ngIf="meta.recentStats?.length">So far: {{ soFarLine() }}</div>
                </div>
                <div class="actions eval-actions">
                    <ng-container *ngIf="!remindMeSent">
                        <input class="eval-email" type="email" placeholder="you@company.com" [(ngModel)]="remindEmail" [disabled]="remindMeSending">
                        <button class="gbtn gbtn-outline gbtn-sm" (click)="sendRemindMe()" [disabled]="remindMeSending || !remindEmail">{{ remindMeSending ? 'Saving…' : 'Email me before it ends' }}</button>
                    </ng-container>
                    <span *ngIf="remindMeSent" class="eval-ok">✓ We'll email you before it ends</span>
                    <select [(ngModel)]="buyPlan" [disabled]="buying" style="padding:5px 9px;border:1px solid #d1d5db;border-radius:7px;font-size:12.5px;background:#fff;color:inherit"><option value="monthly">Monthly</option><option value="annual">Annual · 2 months free</option><option value="lifetime">Lifetime · one-off</option></select>
                    <button class="gbtn gbtn-primary gbtn-sm" (click)="buyLicence()" [disabled]="buying">{{ buying ? 'Opening checkout…' : (buyPlan === 'lifetime' ? 'Buy lifetime →' : (meta?.tier === 'trial' ? 'Subscribe — first charge when the evaluation ends →' : 'Subscribe →')) }}</button>
                    <span *ngIf="claim?.state === 'pending'" style="font-size:12.5px;font-weight:600">⏳ Waiting for checkout to finish — the licence installs itself. <a (click)="checkClaim(true)" style="cursor:pointer;text-decoration:underline">Check now</a></span>
                    <a href="https://huloglobal.com/vendure-plugins/quotations/" target="_blank" class="gbtn gbtn-outline gbtn-sm">Details ↗</a>
                </div>
            </div>
            <div class="update-banner major" *ngIf="meta.tier !== 'trial'">
                <div><strong>🔓 Free tier</strong> — premium features need a licence. Subscribe below (monthly or annual, cancel any time) or buy a lifetime licence. Quoting, sending, chasers and reminders, PDFs, storefront requests and pay links stay free; the features below need a licence. Everything you built is saved and reactivates instantly with a key.
                    <div class="premium-line" *ngIf="meta.premiumFeatures?.length">With a licence: {{ meta.premiumFeatures.join(' · ') }}</div>
                    <div class="sofar-line" *ngIf="meta.recentStats?.length">{{ meta.eval?.source === 'server' ? 'During your evaluation' : 'So far' }}: {{ soFarLine() }}</div>
                </div>
                <div class="actions"><select [(ngModel)]="buyPlan" [disabled]="buying" style="padding:5px 9px;border:1px solid #d1d5db;border-radius:7px;font-size:12.5px;background:#fff;color:inherit"><option value="monthly">Monthly</option><option value="annual">Annual (2 months free)</option><option value="lifetime">Lifetime</option></select>
                    <button class="gbtn gbtn-primary gbtn-sm" (click)="buyLicence()" [disabled]="buying">{{ buying ? 'Opening checkout…' : 'Buy licence →' }}</button>
                    <span *ngIf="claim?.state === 'pending'" style="font-size:12.5px;font-weight:600">⏳ Waiting for checkout to finish — the licence installs itself. <a (click)="checkClaim(true)" style="cursor:pointer;text-decoration:underline">Check now</a></span>
                    <a href="https://huloglobal.com/vendure-plugins/quotations/" target="_blank" class="gbtn gbtn-outline gbtn-sm">Details ↗</a></div>
            </div>
            <div class="licence-notice" *ngIf="meta.notice?.message">{{ meta.notice.message }}</div>
            <div class="update-banner" style="margin-top:8px">
                <div><strong>🔑 Already have a licence key?</strong> Paste it from your purchase email to activate instantly — no .env edit, no redeploy.</div>
                <div class="actions eval-actions">
                    <input class="eval-email" style="min-width:280px" type="text" placeholder="eyJhbGciOi…" [(ngModel)]="licenceKeyInput" [disabled]="activating">
                    <button class="gbtn gbtn-primary gbtn-sm" (click)="activateLicence()" [disabled]="activating || !licenceKeyInput">{{ activating ? 'Verifying…' : 'Activate' }}</button>
                </div>
            </div>
        </vdr-page-block>

        <vdr-page-block *ngIf="!loading">
            <div class="card top-bar"><div class="card-block">
                <div class="tabs" role="tablist">
                    <button class="tab" role="tab" [class.active]="tab==='quotes'" (click)="go('quotes')">Quotes<span class="tab-count" *ngIf="list?.totalItems">{{ list.totalItems }}</span></button>
                    <button class="tab" role="tab" [class.active]="tab==='editor'" (click)="go('editor')">{{ editing?.id ? 'Edit ' + editing.reference : 'New quote' }}</button>
                    <button class="tab" role="tab" [class.active]="tab==='reports'" (click)="go('reports')">Reports</button>
                    <button class="tab" role="tab" [class.active]="tab==='templates'" (click)="go('templates')">Templates<span class="tab-count" *ngIf="templates?.length">{{ templates.length }}</span></button>
                    <button class="tab" role="tab" [class.active]="tab==='settings'" (click)="go('settings')">Settings</button>
                </div>
            </div></div>
        </vdr-page-block>

        <!-- QUOTES LIST -->
        <ng-container *ngIf="!loading && tab==='quotes'">
            <vdr-page-block *ngIf="setupVisible()">
                <div class="card setup-card"><div class="card-block">
                    <div class="row-between" style="margin-bottom:6px">
                        <h3 class="step-title" style="margin:0">Set-up checklist <span class="hint inline">· {{ setupDone() }} of {{ setup.items.length }} done</span></h3>
                        <a class="setup-hide" (click)="hideSetup()">Hide</a>
                    </div>
                    <div class="setup-item" *ngFor="let it of setup.items">
                        <span class="setup-dot" [class.on]="it.done" aria-hidden="true"></span>
                        <div class="setup-text">
                            <strong>{{ it.label }}</strong>
                            <div class="hint" style="margin:2px 0 0">{{ it.hint }}</div>
                        </div>
                        <div class="setup-actions" *ngIf="!it.done">
                            <a class="setup-link" *ngIf="it.tab" (click)="setupGo(it)">{{ it.tab === 'editor' ? 'New quote' : 'Open settings' }}</a>
                            <a class="setup-link" *ngIf="it.url && !it.tab" [href]="it.url" target="_blank">Read how ↗</a>
                            <a class="setup-link" *ngIf="it.dismissible" (click)="dismissSetup(it)">Dismiss</a>
                        </div>
                    </div>
                </div></div>
            </vdr-page-block>
            <vdr-page-block>
                <div class="kpi-row">
                    <div class="kpi" [class.kpi-alert]="openRequests() > 0" (click)="showRequests()" title="Show requests awaiting a quote"><div class="kpi-label">Requests</div><div class="kpi-num">{{ openRequests() }}</div><div class="kpi-sub">{{ openRequests() ? 'waiting for a price' : 'inbox clear' }}</div></div>
                    <div class="kpi"><div class="kpi-label">Sent · 30d</div><div class="kpi-num">{{ stats?.last30?.sent || 0 }}</div><div class="kpi-sub">quotes emailed</div></div>
                    <div class="kpi"><div class="kpi-label">Win rate · 30d</div><div class="kpi-num">{{ stats?.last30?.winRate == null ? '—' : stats.last30.winRate + '%' }}</div><div class="kpi-sub">{{ stats?.last30?.won || 0 }} accepted</div></div>
                    <div class="kpi"><div class="kpi-label">Value won · 30d</div><div class="kpi-num">{{ moneyMap(stats?.last30?.valueWonByCurrency) }}</div><div class="kpi-sub">{{ stats?.last30?.accepted || 0 }} accepted this month</div></div>
                    <div class="kpi"><div class="kpi-label">Open pipeline</div><div class="kpi-num">{{ moneyMap(stats?.pipelineByCurrency) }}</div><div class="kpi-sub">sent + viewed</div></div>
                    <div class="kpi"><div class="kpi-label">Avg response</div><div class="kpi-num">{{ stats?.avgResponseHours == null ? '—' : stats.avgResponseHours + 'h' }}</div><div class="kpi-sub">send → decision</div></div>
                </div>
            </vdr-page-block>
            <vdr-page-block>
                <div class="card"><div class="card-block">
                    <div class="row-between" style="margin-bottom:10px">
                        <div class="picker">
                            <select class="form-select" [(ngModel)]="filterStatus" (ngModelChange)="loadList()">
                                <option value="all">All statuses</option>
                                <option *ngFor="let s of statuses" [value]="s">{{ s }}</option>
                            </select>
                            <input class="form-input" style="min-width:240px" placeholder="Search ref / customer / company / PO" [(ngModel)]="search" (keyup.enter)="loadList()">
                            <button class="gbtn gbtn-outline gbtn-sm" (click)="loadList()">Search</button>
                        </div>
                        <button class="gbtn gbtn-primary gbtn-sm" (click)="newQuote()">+ New quote</button>
                    </div>
                    <table class="table" *ngIf="list?.items?.length; else noQuotes">
                        <thead><tr><th>Ref</th><th>Customer</th><th>Total</th><th>Status</th><th>Valid until</th><th>Updated</th></tr></thead>
                        <tbody>
                            <tr *ngFor="let r of list.items" class="row-click" (click)="openQuote(r.id)">
                                <td><strong>{{ r.reference }}</strong><div class="hint" *ngIf="r.poNumber" title="The customer's purchase-order number">PO {{ r.poNumber }}</div></td>
                                <td>{{ r.customerName }}<span class="hint" *ngIf="r.customerCompany"> · {{ r.customerCompany }}</span><div class="hint">{{ r.customerEmail }}</div></td>
                                <td>{{ money(r.totalPence, r.currency) }}</td>
                                <td><span class="pill" [ngClass]="'st-' + r.status">{{ r.status }}</span></td>
                                <td class="hint">{{ r.validUntil | date:'d MMM y' }}</td>
                                <td class="hint">{{ r.updatedAt | date:'d MMM HH:mm' }}</td>
                            </tr>
                        </tbody>
                    </table>
                    <ng-template #noQuotes><p class="hint">No quotes yet — click <strong>New quote</strong> to build your first one.</p></ng-template>
                    <div class="picker" *ngIf="list && list.totalItems > list.perPage" style="margin-top:10px">
                        <button class="gbtn gbtn-outline gbtn-sm" (click)="page = page - 1; loadList()" [disabled]="page <= 1">‹ Prev</button>
                        <span class="hint">page {{ page }} / {{ maxPage() }}</span>
                        <button class="gbtn gbtn-outline gbtn-sm" (click)="page = page + 1; loadList()" [disabled]="page >= maxPage()">Next ›</button>
                    </div>
                </div></div>
            </vdr-page-block>

            <!-- DETAIL -->
            <vdr-page-block *ngIf="detail">
                <div class="card"><div class="card-block">
                    <div class="row-between">
                        <h3 class="step-title" style="margin:0">{{ detail.reference }} — {{ money(detail.totalPence, detail.currency) }} <span class="pill" [ngClass]="'st-' + detail.status" style="margin-left:8px">{{ detail.status }}</span></h3>
                        <div class="picker">
                            <button class="gbtn gbtn-primary gbtn-sm" *ngIf="canSend(detail)" (click)="send(detail)" [disabled]="busy">{{ detail.sentAt ? 'Re-send' : 'Send to customer' }}</button>
                            <button class="gbtn gbtn-outline gbtn-sm" *ngIf="detail.status==='draft' || detail.status==='requested'" (click)="markSent(detail)" [disabled]="busy" title="You shared the quote yourself (PDF or link): open it for the customer without e-mailing">Mark as sent</button>
                            <button class="gbtn gbtn-primary gbtn-sm" *ngIf="['accepted','converted'].includes(detail.status) && payment?.available && !payment?.paid && !payment?.payUrl" (click)="createPayLink(detail)" [disabled]="busy">Create pay link</button>
                            <button class="gbtn gbtn-outline gbtn-sm" *ngIf="detail.status==='accepted'" (click)="convert(detail)" [disabled]="busy">Convert to order</button>
                            <button class="gbtn gbtn-outline gbtn-sm" *ngIf="isEditable(detail)" (click)="edit(detail)">Edit</button>
                            <button class="gbtn gbtn-outline gbtn-sm" (click)="previewEmail(detail)">Preview email</button>
                            <button class="gbtn gbtn-outline gbtn-sm" (click)="previewPage(detail)" title="The customer page as they see it; not counted as an opening">Preview page</button>
                            <button class="gbtn gbtn-outline gbtn-sm" (click)="openPdf(detail)">PDF</button>
                            <button class="gbtn gbtn-outline gbtn-sm" (click)="saveAsTemplate(detail)" [disabled]="busy">Save as template</button>
                            <button class="gbtn gbtn-outline gbtn-sm" *ngIf="canSend(detail)" (click)="testSend(detail)" [disabled]="busy">Test-send to me</button>
                            <button class="gbtn gbtn-outline gbtn-sm" *ngIf="['sent','viewed','expired','draft'].includes(detail.status)" (click)="extend(detail)" [disabled]="busy">Extend validity</button>
                            <button class="gbtn gbtn-outline gbtn-sm" (click)="duplicate(detail)" [disabled]="busy">Duplicate</button>
                            <button class="gbtn gbtn-outline gbtn-sm" *ngIf="detail.status==='draft' || detail.status==='requested'" (click)="removeQuote(detail)" [disabled]="busy">Delete</button>
                            <button class="gbtn gbtn-outline gbtn-sm" *ngIf="!['accepted','converted','cancelled','draft','requested'].includes(detail.status)" (click)="cancel(detail)" [disabled]="busy">Withdraw</button>
                            <button class="gbtn gbtn-outline gbtn-sm" (click)="detail = null">Close</button>
                        </div>
                    </div>
                    <div class="request-box" *ngIf="detail.requestMessage || detail.status === 'requested'"><strong>Customer request</strong>{{ detail.requestSource ? ' via ' + detail.requestSource : '' }}{{ detail.requestedAt ? ' · ' + (detail.requestedAt | date:'d MMM y HH:mm') : '' }} — catalogue lines are pre-priced at list; free-text lines need a price. Edit, then <strong>Send to customer</strong>.
{{ detail.requestMessage ? '\n' + detail.requestMessage : '' }}</div>
                    <p class="hint" *ngIf="detail.status !== 'draft' && detail.status !== 'requested'">
                        Customer link: <a [href]="detail.publicUrl" target="_blank">{{ detail.publicUrl }}</a>
                        <button class="gbtn gbtn-outline gbtn-sm" style="margin-left:6px" (click)="copyLink(detail)">{{ linkCopied ? 'Copied ✓' : 'Copy' }}</button>
                    </p>
                    <p class="hint" *ngIf="detail.convertedOrderId">Converted to order <a [routerLink]="['/orders', detail.convertedOrderId]">#{{ detail.convertedOrderId }}</a> — open it in Orders to complete.</p>
                    <p class="hint" *ngIf="detail.expiryOfferAt"><span class="pill offer-pill">Last-chance price</span> {{ offerLine(detail) }}</p>
                    <div class="refs-box">
                        <ng-container *ngIf="!refsEdit.open">
                            <span class="hint inline">Customer PO number</span> <strong>{{ detail.poNumber || '—' }}</strong>
                            <span class="hint inline" style="margin-left:16px">VAT number</span> <strong>{{ detail.customerVatNumber || '—' }}</strong>
                            <button class="gbtn gbtn-outline gbtn-sm" style="margin-left:10px" (click)="openRefs(detail)">{{ detail.poNumber || detail.customerVatNumber ? 'Edit' : 'Add' }}</button>
                        </ng-container>
                        <ng-container *ngIf="refsEdit.open">
                            <div class="form-grid">
                                <div class="form-row"><label>Customer PO number <small>(optional)</small></label><input class="form-input" maxlength="64" [(ngModel)]="refsEdit.poNumber" placeholder="Their purchase-order number"></div>
                                <div class="form-row"><label>Customer VAT number <small>(optional)</small></label><input class="form-input" maxlength="32" [(ngModel)]="refsEdit.customerVatNumber" placeholder="e.g. GB 123 4567 89"></div>
                            </div>
                            <div class="picker" style="margin:0">
                                <button class="gbtn gbtn-primary gbtn-sm" (click)="saveRefs(detail)" [disabled]="busy">Save</button>
                                <button class="gbtn gbtn-outline gbtn-sm" (click)="refsEdit.open = false" [disabled]="busy">Cancel</button>
                                <span class="hint inline">Shown to the customer on the quote, its e-mails and PDF. Changing them never re-sends anything.</span>
                            </div>
                            <div class="hint" *ngIf="detail.convertedOrderId" style="margin-top:6px">The draft order keeps the numbers it was given when it was created: change them on the order as well.</div>
                        </ng-container>
                    </div>
                    <div class="request-box" *ngIf="payment && (payment.payUrl || payment.paid || payment.deposit || payment.plan?.deposit)">
                        <strong>Payment</strong>
                        <span *ngIf="payment.paid"> — paid in full{{ payment.paidAt ? ' on ' + (payment.paidAt | date:'d MMM y') : '' }}.</span>
                        <span *ngIf="!payment.paid && payment.payUrl"> — {{ payment.payLabel }}: <a [href]="payment.payUrl" target="_blank">{{ payment.payUrl }}</a>
                            <button class="gbtn gbtn-outline gbtn-sm" style="margin-left:6px" (click)="emailPayLink(detail)" [disabled]="busy">E-mail the link</button></span>
                        <div *ngIf="payment.deposit">Deposit {{ money(payment.deposit.depositPence, detail.currency) }} ({{ payment.deposit.pct }}%): {{ payment.deposit.depositPaid ? 'paid' : 'awaiting payment' }} ·
                            Balance {{ money(payment.deposit.balancePence, detail.currency) }}: {{ payment.deposit.balancePaid ? 'paid' : (payment.deposit.balanceLink ? 'pay link sent or ready' : 'not requested yet') }}
                            <button class="gbtn gbtn-outline gbtn-sm" *ngIf="payment.deposit.depositPaid && !payment.deposit.balancePaid" (click)="balance(detail)" [disabled]="busy">E-mail the balance link</button></div>
                        <div *ngIf="!payment.deposit && payment.plan?.deposit && !payment.payUrl" class="hint">On acceptance the customer pays a deposit of {{ money(payment.plan.deposit, detail.currency) }} ({{ payment.plan.pct }}%) first, then the balance.</div>
                    </div>
                    <div class="request-box" *ngIf="depositEditable(detail)">
                        <strong>Deposit for this quote</strong>
                        <div class="picker" style="margin-top:6px">
                            <select class="form-select" [(ngModel)]="depositEdit.mode"><option value="">Default ({{ proSettings?.settings?.depositPct || 0 }}%)</option><option value="none">No deposit</option><option value="pct">Deposit of</option></select>
                            <input class="form-input num-in" type="number" min="1" max="99" step="0.01" *ngIf="depositEdit.mode==='pct'" [(ngModel)]="depositEdit.pct"> <span *ngIf="depositEdit.mode==='pct'">%</span>
                            <button class="gbtn gbtn-outline gbtn-sm" (click)="saveDeposit(detail)" [disabled]="busy">Save deposit</button>
                        </div>
                    </div>
                    <div class="request-box" *ngIf="approval?.configured && approval.status !== 'not_needed'">
                        <strong>Discount approval</strong> — {{ approvalLabel() }}
                        <div class="hint">{{ approval.reasons.join('; ') }}</div>
                        <div class="hint" *ngIf="!approval.active">Paused until a licence is active: quotes can be sent without approval meanwhile.</div>
                        <div *ngIf="approval.row?.comment" class="hint">“{{ approval.row.comment }}” — {{ approval.row.decidedBy }}</div>
                        <div class="picker" style="margin-top:6px" *ngIf="approval.active">
                            <button class="gbtn gbtn-primary gbtn-sm" *ngIf="['needed','rejected','stale'].includes(approval.status) && ['draft','requested','sent','viewed','expired'].includes(detail.status)" (click)="requestApproval(detail)" [disabled]="busy">Request approval</button>
                            <ng-container *ngIf="approval.status === 'pending'">
                                <ng-container *ngIf="approval.canDecide; else noDecide">
                                    <input class="form-input" style="min-width:240px" placeholder="Comment (optional)" [(ngModel)]="approvalComment">
                                    <button class="gbtn gbtn-primary gbtn-sm" (click)="decide(detail, 'approve')" [disabled]="busy">Approve</button>
                                    <button class="gbtn gbtn-outline gbtn-sm" (click)="decide(detail, 'reject')" [disabled]="busy">Reject</button>
                                </ng-container>
                                <ng-template #noDecide><span class="hint">{{ approval.cannotDecideReason }}</span></ng-template>
                            </ng-container>
                        </div>
                    </div>
                    <table class="table">
                        <thead><tr><th>Item</th><th class="num">Qty</th><th class="num">Unit</th><th class="num">Disc.</th><th class="num">Total</th></tr></thead>
                        <tbody>
                            <tr *ngFor="let l of detail.lines">
                                <td>{{ l.description }}<div class="hint" *ngIf="l.sku || l.partNumber"><span *ngIf="l.sku">SKU {{ l.sku }}</span><span *ngIf="l.sku && l.partNumber"> · </span><span *ngIf="l.partNumber">{{ partLabel() }} {{ l.partNumber }}</span><span *ngIf="partNumbersOn() && !l.partNumber" class="pn-cust"> · {{ meta?.partNumbers?.hideSku ? 'no code shown to the customer' : 'the customer sees the SKU' }}</span></div></td>
                                <td class="num">{{ l.quantity }}</td>
                                <td class="num">{{ money(l.unitPricePence, detail.currency) }}</td>
                                <td class="num">{{ l.lineDiscountPercent > 0 ? l.lineDiscountPercent + '%' : '—' }}</td>
                                <td class="num">{{ money(l.totalPence, detail.currency) }}</td>
                            </tr>
                            <tr *ngFor="let r of totalsRows(detail)"><td colspan="4" class="num" [class.hint]="!r.grand"><strong *ngIf="r.grand">{{ r.label }}</strong><span *ngIf="!r.grand">{{ r.label }}</span></td><td class="num"><strong *ngIf="r.grand">{{ money(r.pence, detail.currency) }}</strong><span *ngIf="!r.grand">{{ r.negative ? '−' : '' }}{{ money(r.pence, detail.currency) }}</span></td></tr>
                        </tbody>
                    </table>
                    <div *ngIf="detail.acceptedBy" class="hint" style="margin-top:8px">Signed: <strong>{{ detail.acceptedBy }}</strong><span *ngIf="detail.responseComment"> — “{{ detail.responseComment }}”</span></div>
                    <div class="hint" *ngIf="detail.preparedByName" style="margin-top:8px">Sent as <strong>{{ detail.preparedByName }}</strong> ({{ detail.preparedByEmail }})</div>
                    <h4 class="step-title" style="margin-top:16px">Activity</h4>
                    <div class="picker" style="margin:0 0 8px">
                        <input class="form-input" style="min-width:320px" placeholder="Add an internal note (never shown to the customer)" [(ngModel)]="commentText" (keyup.enter)="addComment(detail)">
                        <button class="gbtn gbtn-outline gbtn-sm" (click)="addComment(detail)" [disabled]="busy || !commentText">Add note</button>
                    </div>
                    <table class="table">
                        <tbody><tr *ngFor="let e of detail.events">
                            <td class="hint" style="white-space:nowrap">{{ e.createdAt | date:'d MMM HH:mm' }}</td>
                            <td><span class="pill" [ngClass]="'st-' + e.type">{{ e.type }}</span></td>
                            <td>{{ e.detail }}<span class="hint" *ngIf="e.actor"> · {{ e.actor }}</span></td>
                        </tr></tbody>
                    </table>
                </div></div>
            </vdr-page-block>
        </ng-container>

        <!-- EDITOR (step-by-step wizard) -->
        <ng-container *ngIf="!loading && tab==='editor'">
            <vdr-page-block>
                <div class="card"><div class="card-block">
                    <div class="wiz-head">
                        <h3 class="step-title" style="margin:0">{{ editing.id ? 'Edit ' + editing.reference : 'New quote' }}</h3>
                        <div class="wiz-steps" role="tablist">
                            <button *ngFor="let st of wizSteps; let i = index" class="wiz-step" role="tab"
                                [class.active]="step === i + 1" [class.done]="step > i + 1" [class.locked]="!canJump(i + 1)"
                                (click)="goStep(i + 1)">
                                <span class="wiz-dot">{{ step > i + 1 ? '✓' : i + 1 }}</span>{{ st }}
                            </button>
                        </div>
                    </div>

                    <!-- STEP 1 · Who is it for? -->
                    <div *ngIf="step === 1">
                        <p class="hint">Who is this quote for — and who is it from? Search your customers, or just type the details.</p>
                        <div class="form-grid">
                            <div class="form-row wide" style="position:relative"><label>Find an existing customer</label>
                                <input class="form-input" placeholder="Start typing a name or email…" [(ngModel)]="customerSearch" (ngModelChange)="searchCustomers()">
                                <div class="dropdown" *ngIf="customerResults.length">
                                    <div class="dropdown-item" *ngFor="let c of customerResults" (click)="pickCustomer(c)">
                                        {{ c.firstName }} {{ c.lastName }} <span class="hint">{{ c.emailAddress }}<span *ngIf="c.company"> · {{ c.company }}</span></span>
                                    </div>
                                </div></div>
                            <div class="form-row"><label>Customer name *</label><input class="form-input" [(ngModel)]="editing.customerName" placeholder="Jane Smith"></div>
                            <div class="form-row"><label>Customer email *</label><input class="form-input" [(ngModel)]="editing.customerEmail" placeholder="jane@company.com"></div>
                            <div class="form-row"><label>Company <small>(optional)</small></label><input class="form-input" [(ngModel)]="editing.customerCompany"></div>
                            <div class="form-row"><label>Phone <small>(optional)</small></label><input class="form-input" [(ngModel)]="editing.customerPhone"></div>
                            <div class="form-row"><label>Customer PO number <small>(optional)</small></label><input class="form-input" maxlength="64" [(ngModel)]="editing.poNumber" placeholder="Their purchase-order number"></div>
                            <div class="form-row"><label>Customer VAT number <small>(optional)</small></label><input class="form-input" maxlength="32" [(ngModel)]="editing.customerVatNumber" placeholder="e.g. GB 123 4567 89"></div>
                            <div class="form-row" *ngIf="configs.length > 1"><label>Sales channel</label>
                                <select class="form-select" [(ngModel)]="editing.channelId" [disabled]="!!editing.id">
                                    <option *ngFor="let c of configs" [ngValue]="c.channelId">{{ c.channelCode }}</option>
                                </select></div>
                            <div class="form-row" style="position:relative"><label>Send as</label>
                                <input class="form-input" [(ngModel)]="staffSearch" (ngModelChange)="searchStaff()" [placeholder]="editing.preparedByName || 'Search staff…'">
                                <div class="dropdown" *ngIf="staffResults.length">
                                    <div class="dropdown-item" *ngFor="let st of staffResults" (click)="pickStaff(st)">
                                        {{ st.firstName }} {{ st.lastName }} <span class="hint">{{ st.emailAddress }}</span>
                                    </div>
                                </div>
                                <div class="hint" style="margin-top:4px" *ngIf="editing.preparedByName">From <strong>{{ editing.preparedByName }}</strong> — replies go to {{ editing.preparedByEmail }}</div></div>
                        </div>
                    </div>

                    <!-- STEP 2 · What are you quoting? -->
                    <div *ngIf="step === 2">
                        <p class="hint">Search your catalogue — the current price fills in automatically — or add a custom line for services and one-offs.</p>
                        <div class="picker" style="position:relative">
                            <input class="form-input" style="min-width:320px" placeholder="Search products by name or SKU…" [(ngModel)]="variantSearch" (ngModelChange)="searchVariants()">
                            <button class="gbtn gbtn-outline gbtn-sm" (click)="addCustomLine()">+ Custom line</button>
                            <div class="dropdown" *ngIf="variantResults.length">
                                <div class="dropdown-item" *ngFor="let v of variantResults" (click)="addVariantLine(v)">
                                    {{ v.name }} <span class="hint">{{ v.sku }}<span *ngIf="v.partNumber"> · {{ partLabel() }} {{ v.partNumber }}</span> · {{ money(v.pricePence) }}</span>
                                </div>
                            </div>
                        </div>
                        <table class="table" *ngIf="editing.lines.length">
                            <thead><tr><th style="min-width:260px">Description</th><th *ngIf="partNumbersOn()" title="Shown to the customer instead of the SKU. Empty: the catalogue's part number, if it has one.">{{ partLabel() }}</th><th>Qty</th><th>Unit £ ({{ editing.pricesIncludeTax ? 'inc' : 'ex' }} VAT)</th><th>Disc %</th><th class="num">Total</th><th></th></tr></thead>
                            <tbody>
                                <tr *ngFor="let l of editing.lines; let i = index">
                                    <td><input class="form-input" [(ngModel)]="l.description"><div class="hint" *ngIf="l.sku">SKU {{ l.sku }}</div></td>
                                    <td *ngIf="partNumbersOn()"><input class="form-input pn-in" maxlength="64" [(ngModel)]="l.partNumber" [placeholder]="l.productVariantId ? 'From catalogue' : 'Optional'"></td>
                                    <td><input class="form-input num-in" type="number" min="1" [(ngModel)]="l.quantity"></td>
                                    <td><input class="form-input num-in" type="number" min="0" step="0.01" [ngModel]="l.unitPricePence / 100" (ngModelChange)="l.unitPricePence = toPence($event)"></td>
                                    <td><input class="form-input num-in" type="number" min="0" max="100" [(ngModel)]="l.lineDiscountPercent"></td>
                                    <td class="num">{{ money(lineTotal(l)) }}</td>
                                    <td><button class="gbtn gbtn-outline gbtn-sm" (click)="editing.lines.splice(i, 1)">✕</button></td>
                                </tr>
                            </tbody>
                        </table>
                        <p class="hint" *ngIf="!editing.lines.length">Nothing added yet — search above or add a custom line.</p>
                        <div class="totals-preview" *ngIf="editing.lines.length"><strong>Items total {{ money(itemsTotal()) }} {{ editing.pricesIncludeTax ? 'inc' : 'ex' }} VAT</strong></div>
                    </div>

                    <!-- STEP 3 · Pricing & terms -->
                    <div *ngIf="step === 3">
                        <p class="hint">Fine-tune the deal. The defaults come from your channel settings — most quotes need no changes here.</p>
                        <div class="form-grid">
                            <div class="form-row"><label>Quote discount</label>
                                <div class="picker">
                                    <select class="form-select" [(ngModel)]="editing.discountType">
                                        <option value="none">None</option><option value="percent">Percent</option><option value="fixed">Fixed £</option>
                                    </select>
                                    <input class="form-input num-in" type="number" min="0" [disabled]="editing.discountType==='none'"
                                        [ngModel]="editing.discountType==='fixed' ? editing.discountValue / 100 : editing.discountValue"
                                        (ngModelChange)="editing.discountValue = editing.discountType==='fixed' ? toPence($event) : $event">
                                </div>
                                <div class="hint" *ngIf="editOffer" style="margin-top:4px">{{ editOffer }}</div></div>
                            <div class="form-row"><label>VAT rate</label>
                                <div class="picker">
                                    <select class="form-select" [ngModel]="vatChoice(editing.vatRate)" (ngModelChange)="setVat($event)">
                                        <option *ngFor="let v of vatOptions" [ngValue]="v.value">{{ v.label }}</option>
                                    </select>
                                    <input *ngIf="vatCustom" class="form-input num-in" type="number" min="0" max="100" [(ngModel)]="editing.vatRate">
                                </div></div>
                            <div class="form-row"><label>Prices</label>
                                <label class="hint"><input type="checkbox" [(ngModel)]="editing.pricesIncludeTax"> Line prices include VAT</label>
                                <div class="hint">{{ editing.pricesIncludeTax ? 'The total is the sum of the lines; the VAT inside it is shown separately.' : 'VAT is added on top of the lines.' }} Catalogue prices follow your channel's "prices include tax" setting.</div></div>
                            <div class="form-row"><label>Valid for</label>
                                <div class="picker">
                                    <select class="form-select" [ngModel]="daysChoice(editing.validityDays)" (ngModelChange)="setValidity($event)">
                                        <option *ngFor="let d of validityOptions" [ngValue]="d.value">{{ d.label }}</option>
                                    </select>
                                    <input *ngIf="validityCustom" class="form-input num-in" type="number" min="1" [(ngModel)]="editing.validityDays">
                                </div></div>
                            <div class="form-row"><label>Currency</label>
                                <select class="form-select" [(ngModel)]="editing.currency">
                                    <option *ngFor="let c of currencyOptions" [value]="c">{{ c }}</option>
                                </select></div>
                            <div class="form-row wide"><label>Note to the customer <small>(optional — shown on the quote)</small></label><textarea class="form-input" rows="2" [(ngModel)]="editing.notes"></textarea></div>
                            <div class="form-row wide"><label>Terms</label><textarea class="form-input" rows="3" [(ngModel)]="editing.terms"></textarea></div>
                            <div class="form-row wide"><label>Internal notes <small>(your team only — never shown to the customer)</small></label><textarea class="form-input" rows="2" [(ngModel)]="editing.internalNotes"></textarea></div>
                        </div>
                    </div>

                    <!-- STEP 4 · Review & send -->
                    <div *ngIf="step === 4">
                        <p class="hint">This is what {{ editing.customerName || 'the customer' }} will see. Happy? Send it — or save it as a draft to finish later.</p>
                        <div class="review-card">
                            <div class="review-head">
                                <span><strong>{{ editing.customerName }}</strong><span *ngIf="editing.customerCompany"> · {{ editing.customerCompany }}</span><br><span class="hint">{{ editing.customerEmail }}</span>
                                    <span class="hint" *ngIf="editing.poNumber || editing.customerVatNumber"><br><span *ngIf="editing.poNumber">PO {{ editing.poNumber }}</span><span *ngIf="editing.poNumber && editing.customerVatNumber"> · </span><span *ngIf="editing.customerVatNumber">VAT {{ editing.customerVatNumber }}</span></span></span>
                                <span class="hint" style="text-align:right">From {{ editing.preparedByName || '—' }}<br>Valid {{ editing.validityDays }} days</span>
                            </div>
                            <table class="table">
                                <tbody>
                                    <tr *ngFor="let l of editing.lines">
                                        <td>{{ l.description }}<div class="hint" *ngIf="customerCode(l)">{{ customerCode(l) }}</div></td>
                                        <td class="num">{{ l.quantity }} × {{ money(l.unitPricePence) }}<span *ngIf="l.lineDiscountPercent > 0"> −{{ l.lineDiscountPercent }}%</span></td>
                                        <td class="num">{{ money(lineTotal(l)) }}</td>
                                    </tr>
                                    <tr *ngFor="let r of previewRows()"><td colspan="2" class="num" [class.hint]="!r.grand"><strong *ngIf="r.grand">{{ r.label }}</strong><span *ngIf="!r.grand">{{ r.label }}</span></td><td class="num"><strong *ngIf="r.grand">{{ money(r.pence) }}</strong><span *ngIf="!r.grand">{{ r.negative ? '−' : '' }}{{ money(r.pence) }}</span></td></tr>
                                </tbody>
                            </table>
                        </div>
                    </div>

                    <div class="wiz-footer">
                        <button class="gbtn gbtn-outline" *ngIf="step > 1" (click)="step = step - 1">‹ Back</button>
                        <span class="wiz-hint hint">{{ stepHint() }}</span>
                        <span style="flex:1"></span>
                        <button class="gbtn gbtn-outline" (click)="go('quotes')">Cancel</button>
                        <button class="gbtn gbtn-outline" *ngIf="step === 4" (click)="save(false)" [disabled]="busy || !valid()">{{ busy ? 'Saving…' : 'Save draft' }}</button>
                        <button class="gbtn gbtn-primary" *ngIf="step < 4" (click)="nextStep()" [disabled]="!canNext()">Next ›</button>
                        <button class="gbtn gbtn-primary" *ngIf="step === 4" (click)="save(true)" [disabled]="busy || !valid()">Send quote →</button>
                    </div>
                </div></div>
            </vdr-page-block>
        </ng-container>

        <!-- REPORTS -->
        <ng-container *ngIf="!loading && tab==='reports'">
            <vdr-page-block>
                <div class="card"><div class="card-block">
                    <h3 class="step-title">Last 12 months</h3>
                    <p class="hint">Quotes created and sent each month, how many were accepted (by the month the customer accepted), the win rate on the quotes sent that month, and the value won in each currency. Currencies are never added together.</p>
                    <table class="table" *ngIf="monthly?.months?.length">
                        <thead><tr><th>Month</th><th class="num">Created</th><th class="num">Sent</th><th class="num">Accepted</th><th class="num">Win rate</th><th class="num">Value won</th></tr></thead>
                        <tbody><tr *ngFor="let m of monthly.months">
                            <td>{{ m.month }}</td><td class="num">{{ m.created }}</td><td class="num">{{ m.sent }}</td><td class="num">{{ m.accepted }}</td>
                            <td class="num">{{ m.winRatePct == null ? '—' : m.winRatePct + '%' }}</td><td class="num">{{ moneyMap(m.wonByCurrency) }}</td>
                        </tr></tbody>
                    </table>
                </div></div>
            </vdr-page-block>
            <vdr-page-block>
                <div class="card"><div class="card-block">
                    <div class="row-between">
                        <h3 class="step-title" style="margin:0">Sales by staff and source <span class="hint inline" *ngIf="meta?.tier === 'free'">· needs a licence</span></h3>
                        <div class="picker">
                            <input class="form-input" type="date" [(ngModel)]="reportFrom"> → <input class="form-input" type="date" [(ngModel)]="reportTo">
                            <button class="gbtn gbtn-outline gbtn-sm" (click)="loadSales()">Show</button>
                            <button class="gbtn gbtn-outline gbtn-sm" (click)="downloadCsv()">Download CSV</button>
                        </div>
                    </div>
                    <p class="hint" *ngIf="salesError">{{ salesError }}</p>
                    <ng-container *ngIf="sales">
                        <h4 class="step-title" style="margin-top:12px">By member of staff (quotes sent {{ sales.from }} – {{ sales.to }})</h4>
                        <table class="table"><thead><tr><th>Prepared by</th><th class="num">Sent</th><th class="num">Won</th><th class="num">Win rate</th><th class="num">Value won</th><th class="num">Avg. hours to accept</th></tr></thead>
                            <tbody><tr *ngFor="let r of sales.byStaff"><td>{{ r.name || r.email || 'The store' }}<div class="hint" *ngIf="r.email">{{ r.email }}</div></td><td class="num">{{ r.sent }}</td><td class="num">{{ r.won }}</td><td class="num">{{ r.winRatePct }}%</td><td class="num">{{ moneyMap(r.wonByCurrency) }}</td><td class="num">{{ r.avgAcceptHours == null ? '—' : r.avgAcceptHours }}</td></tr></tbody></table>
                        <h4 class="step-title" style="margin-top:12px">By source (quotes created)</h4>
                        <table class="table"><thead><tr><th>Source</th><th class="num">Created</th><th class="num">Sent</th><th class="num">Won</th><th class="num">Win rate</th><th class="num">Value won</th></tr></thead>
                            <tbody><tr *ngFor="let r of sales.bySource"><td>{{ sourceLabel(r.source) }}</td><td class="num">{{ r.created }}</td><td class="num">{{ r.sent }}</td><td class="num">{{ r.won }}</td><td class="num">{{ r.winRatePct }}%</td><td class="num">{{ moneyMap(r.wonByCurrency) }}</td></tr></tbody></table>
                    </ng-container>
                </div></div>
            </vdr-page-block>
        </ng-container>

        <!-- TEMPLATES -->
        <ng-container *ngIf="!loading && tab==='templates'">
            <vdr-page-block>
                <div class="card"><div class="card-block">
                    <h3 class="step-title">Quote templates <span class="hint inline" *ngIf="meta?.tier === 'free'">· needs a licence</span></h3>
                    <p class="hint">A template keeps the reusable part of a quote: lines, discounts, VAT, notes, terms, validity and currency (never the customer or internal notes). Save one from any quote with <strong>Save as template</strong>; start a new draft from it here.</p>
                    <table class="table" *ngIf="templates?.length; else noTemplates">
                        <thead><tr><th>Name</th><th class="num">Lines</th><th>Currency</th><th>Updated</th><th></th></tr></thead>
                        <tbody><tr *ngFor="let t of templates">
                            <td><strong>{{ t.name }}</strong></td><td class="num">{{ t.lines }}</td><td>{{ t.currency }}</td><td class="hint">{{ t.updatedAt | date:'d MMM y' }}</td>
                            <td class="num"><div class="picker" style="justify-content:flex-end">
                                <button class="gbtn gbtn-primary gbtn-sm" (click)="newFromTemplate(t)" [disabled]="busy">New quote</button>
                                <button class="gbtn gbtn-outline gbtn-sm" (click)="renameTemplate(t)" [disabled]="busy">Rename</button>
                                <button class="gbtn gbtn-outline gbtn-sm" (click)="deleteTemplate(t)" [disabled]="busy">Delete</button>
                            </div></td>
                        </tr></tbody>
                    </table>
                    <ng-template #noTemplates><p class="hint">No templates yet.</p></ng-template>
                </div></div>
            </vdr-page-block>
        </ng-container>

        <!-- SETTINGS -->
        <ng-container *ngIf="!loading && tab==='settings' && cfg">
            <vdr-page-block>
                <div class="card"><div class="card-block">
                    <div class="chan-row" *ngIf="configs.length > 1">
                        <label class="lbl">Channel</label>
                        <select class="form-select" [(ngModel)]="cfgIdx" (ngModelChange)="cfg = configs[cfgIdx]">
                            <option *ngFor="let c of configs; let i = index" [ngValue]="i">{{ c.channelCode }}</option>
                        </select>
                    </div>
                    <h3 class="step-title">Branding &amp; contact</h3>
                    <div class="form-grid">
                        <div class="form-row"><label>Business name</label><input class="form-input" [(ngModel)]="cfg.businessName" placeholder="ELITE"></div>
                        <div class="form-row"><label>Reply-to email</label><input class="form-input" [(ngModel)]="cfg.replyTo" placeholder="sales@company.com"></div>
                        <div class="form-row"><label>Notify on accept/decline</label><input class="form-input" [(ngModel)]="cfg.notifyEmail" placeholder="sales@company.com"></div>
                        <div class="form-row"><label>Logo URL</label><input class="form-input" [(ngModel)]="cfg.logoUrl" placeholder="https://…/logo.png"></div>
                        <div class="form-row"><label>Accent colour</label>
                            <div class="picker">
                                <button *ngFor="let a of accentSwatches" class="swatch" [style.background]="a" [class.on]="cfg.accentColor === a" (click)="cfg.accentColor = a" [attr.aria-label]="'Accent ' + a"></button>
                                <input class="form-input" style="max-width:110px" [(ngModel)]="cfg.accentColor" placeholder="#1d4ed8">
                            </div></div>
                        <div class="form-row"><label>Currency</label>
                            <select class="form-select" [(ngModel)]="cfg.currency">
                                <option *ngFor="let c of currencyOptions" [value]="c">{{ c }}</option>
                            </select></div>
                        <div class="form-row"><label>Website</label><input class="form-input" [(ngModel)]="cfg.websiteUrl" placeholder="https://your-shop.com"></div>
                        <div class="form-row"><label>Phone</label><input class="form-input" [(ngModel)]="cfg.phone" placeholder="+44 …"></div>
                        <div class="form-row wide"><label>Business address <small>(shown in email + quote footers)</small></label><input class="form-input" [(ngModel)]="cfg.addressText"></div>
                        <div class="form-row wide"><label>Footer note <small>(e.g. company number, VAT number)</small></label><input class="form-input" [(ngModel)]="cfg.footerNote"></div>
                    </div>
                    <h3 class="step-title" style="margin-top:14px">Defaults &amp; numbering</h3>
                    <div class="form-grid">
                        <div class="form-row"><label>Reference prefix</label><input class="form-input" [(ngModel)]="cfg.numberPrefix" placeholder="Q-"></div>
                        <div class="form-row"><label>Default validity</label>
                            <select class="form-select" [(ngModel)]="cfg.defaultValidityDays">
                                <option *ngFor="let d of validityPresets" [ngValue]="d">{{ d }} days</option>
                            </select></div>
                        <div class="form-row"><label>Default VAT rate</label>
                            <select class="form-select" [(ngModel)]="cfg.defaultVatRate">
                                <option *ngFor="let v of vatPresets" [ngValue]="v">{{ v }}%</option>
                            </select></div>
                        <div class="form-row wide"><label>Default terms</label><textarea class="form-input" rows="3" [(ngModel)]="cfg.defaultTerms"></textarea></div>
                    </div>
                    <h3 class="step-title" style="margin-top:14px">Follow-ups</h3>
                    <div class="form-grid">
                        <div class="form-row"><label>Chase unopened quotes</label>
                            <span class="gb-switch-group">
                                <button class="gb-switch" role="switch" [attr.aria-checked]="cfg.chaserEnabled" [class.on]="cfg.chaserEnabled" (click)="cfg.chaserEnabled = !cfg.chaserEnabled"><span class="gb-switch-knob"></span></button>
                                <span class="gb-switch-label">{{ cfg.chaserEnabled ? 'One reminder if unopened' : 'Off' }}</span>
                            </span></div>
                        <div class="form-row"><label>Chase after</label>
                            <select class="form-select" [(ngModel)]="cfg.chaserAfterDays" [disabled]="!cfg.chaserEnabled">
                                <option *ngFor="let d of [1,2,3,4,5,7,10,14]" [ngValue]="d">{{ d }} day{{ d === 1 ? '' : 's' }}</option>
                            </select></div>
                        <div class="form-row"><label>Expiry reminder</label>
                            <select class="form-select" [(ngModel)]="cfg.expiryReminderDays">
                                <option [ngValue]="0">Off</option>
                                <option *ngFor="let d of [1,2,3,5,7]" [ngValue]="d">{{ d }} day{{ d === 1 ? '' : 's' }} before</option>
                            </select></div>
                        <div class="form-row wide"><label>Last-chance price <span class="hint inline" *ngIf="proSettings && !proSettings.premium">· needs a licence (settings are kept)</span></label>
                            <div class="picker" style="margin:0">
                                <span class="gb-switch-group">
                                    <button class="gb-switch" role="switch" [attr.aria-checked]="cfg.expiryOfferEnabled" [class.on]="cfg.expiryOfferEnabled" (click)="cfg.expiryOfferEnabled = !cfg.expiryOfferEnabled"><span class="gb-switch-knob"></span></button>
                                    <span class="gb-switch-label">{{ cfg.expiryOfferEnabled ? 'On' : 'Off' }}</span>
                                </span>
                                <input class="form-input num-in" type="number" min="0.5" max="50" step="0.5" [(ngModel)]="cfg.expiryOfferPercent" [disabled]="!cfg.expiryOfferEnabled" aria-label="Percentage taken off"> <span>% off,</span>
                                <select class="form-select" style="max-width:220px" [(ngModel)]="cfg.expiryOfferDays" [disabled]="!cfg.expiryOfferEnabled" aria-label="Days before expiry">
                                    <option *ngFor="let d of offerDayOptions" [ngValue]="d">{{ d }} day{{ d === 1 ? '' : 's' }} before expiry</option>
                                </select>
                            </div>
                            <div class="hint" style="margin-top:4px">Some days before a sent quote expires, take this percentage off its price and e-mail the customer once. Accepting converts at the reduced price.</div>
                            <div class="hint" *ngIf="cfg.expiryOfferEnabled && cfg.expiryOfferDays >= cfg.defaultValidityDays">Quotes valid for {{ cfg.expiryOfferDays }} day{{ cfg.expiryOfferDays === 1 ? '' : 's' }} or less never get it, and your default validity is {{ cfg.defaultValidityDays }} days.</div></div>
                        <div class="form-row"><label>Email me when a quote is first opened</label>
                            <span class="gb-switch-group">
                                <button class="gb-switch" role="switch" [attr.aria-checked]="cfg.notifyOnView" [class.on]="cfg.notifyOnView" (click)="cfg.notifyOnView = !cfg.notifyOnView"><span class="gb-switch-knob"></span></button>
                                <span class="gb-switch-label">{{ cfg.notifyOnView ? 'On — great for timing the follow-up call' : 'Off' }}</span>
                            </span></div>
                    </div>
                    <h3 class="step-title" style="margin-top:14px">Quote requests from your storefront</h3>
                    <p class="hint" style="margin:0 0 8px">Customers can ask for a quote from your site — a basket, a product page, a calculator or a plain form. Each request lands here as <span class="pill st-requested">requested</span> with catalogue lines pre-priced, the notify address above hears about it, and the customer gets the acknowledgement below. Your storefront posts JSON to <code>POST {{ apiBase() }}/quotations/request</code> with the channel's <code>vendure-token</code> header (see the README for the snippet).</p>
                    <div class="form-grid">
                        <div class="form-row"><label>Accept quote requests</label>
                            <span class="gb-switch-group">
                                <button class="gb-switch" role="switch" [attr.aria-checked]="cfg.acceptRequests" [class.on]="cfg.acceptRequests" (click)="cfg.acceptRequests = !cfg.acceptRequests"><span class="gb-switch-knob"></span></button>
                                <span class="gb-switch-label">{{ cfg.acceptRequests ? 'On — requests create quotes in your inbox' : 'Off — the endpoint refuses requests for this channel' }}</span>
                            </span></div>
                        <div class="form-row wide"><label>Acknowledgement email to the customer <span class="hint">(variables: {{ '{{customerName}} {{reference}} {{summary}} {{businessName}}' }})</span></label>
                            <textarea class="form-input" rows="7" [(ngModel)]="cfg.requestAckBody"></textarea></div>
                    </div>
                    <h3 class="step-title" style="margin-top:14px">PDF and payment</h3>
                    <div class="form-grid">
                        <div class="form-row"><label>Attach the quote as a PDF</label>
                            <span class="gb-switch-group">
                                <button class="gb-switch" role="switch" [attr.aria-checked]="cfg.attachPdf" [class.on]="cfg.attachPdf" (click)="cfg.attachPdf = !cfg.attachPdf"><span class="gb-switch-knob"></span></button>
                                <span class="gb-switch-label">{{ cfg.attachPdf ? 'On — the quote e-mail carries the PDF' : 'Off — the PDF is a link on the quote page' }}</span>
                            </span></div>
                        <div class="form-row"><label>Pay link on acceptance</label>
                            <span class="gb-switch-group">
                                <button class="gb-switch" role="switch" [attr.aria-checked]="cfg.payLinkOnAccept" [class.on]="cfg.payLinkOnAccept" (click)="cfg.payLinkOnAccept = !cfg.payLinkOnAccept" [disabled]="!proSettings?.payLinks?.available"><span class="gb-switch-knob"></span></button>
                                <span class="gb-switch-label">{{ !proSettings?.payLinks?.available ? 'Needs HULO Payments for Vendure (pay links)' : cfg.payLinkOnAccept ? 'On — the customer is e-mailed a pay link as soon as they accept' : 'Off — create the pay link from the quote' }}</span>
                            </span></div>
                    </div>
                    <h3 class="step-title" style="margin-top:14px">Quote email</h3>
                    <div class="form-grid">
                        <div class="form-row wide"><label>Subject</label><input class="form-input" [(ngModel)]="cfg.emailSubject"></div>
                        <div class="form-row wide"><label>Body
                            <select class="form-select" style="margin-left:10px;max-width:220px" [ngModel]="''" (ngModelChange)="insertVar($event)">
                                <option value="" disabled selected>Insert variable…</option>
                                <option *ngFor="let v of templateVars" [value]="v">{{ v }}</option>
                            </select></label>
                            <textarea class="form-input" rows="7" [(ngModel)]="cfg.emailBody"></textarea>
                            <div class="hint" style="margin-top:4px">Variables: {{ '{' }}{{ '{' }}reference{{ '}' }}{{ '}' }}, {{ '{' }}{{ '{' }}customerName{{ '}' }}{{ '}' }}, {{ '{' }}{{ '{' }}businessName{{ '}' }}{{ '}' }}, {{ '{' }}{{ '{' }}total{{ '}' }}{{ '}' }}, {{ '{' }}{{ '{' }}validUntil{{ '}' }}{{ '}' }}, {{ '{' }}{{ '{' }}quoteUrl{{ '}' }}{{ '}' }}</div></div>
                    </div>
                    <div class="picker" style="margin-top:14px">
                        <button class="gbtn gbtn-primary" (click)="saveConfig()" [disabled]="busy">{{ busy ? 'Saving…' : 'Save settings' }}</button>
                    </div>
                </div></div>
            </vdr-page-block>
            <vdr-page-block>
                <div class="card"><div class="card-block">
                    <h3 class="step-title">Weekly report <span class="hint inline" *ngIf="digest && !digest.premium">· needs a licence (settings are kept)</span></h3>
                    <p class="hint">Every Monday at 08:00 (server time) Quotations emails a short report: quotes created, sent and accepted, value won, storefront requests and win rate for the week against the week before, plus the next set-up step. Needs the same SMTP settings as quote emails.</p>
                    <div class="form-grid" *ngIf="digest; else digestLoading">
                        <div class="form-row"><label>Send the weekly report</label>
                            <span class="gb-switch-group">
                                <button class="gb-switch" role="switch" [attr.aria-checked]="digest.enabled" [class.on]="digest.enabled" (click)="toggleDigest()" [disabled]="digestBusy"><span class="gb-switch-knob"></span></button>
                                <span class="gb-switch-label">{{ digest.enabled ? 'On — Monday 08:00' : 'Off' }}</span>
                            </span></div>
                        <div class="form-row"><label>Recipient</label>
                            <div class="picker" style="margin:0">
                                <input class="form-input" type="email" style="min-width:260px" [(ngModel)]="digestRecipient" [placeholder]="digest.defaultRecipient ? 'Defaults to ' + digest.defaultRecipient : 'No default yet — add a notify address above'">
                                <button class="gbtn gbtn-outline gbtn-sm" (click)="saveDigestRecipient()" [disabled]="digestBusy">Save</button>
                            </div></div>
                        <div class="form-row wide">
                            <div class="hint" style="margin:0 0 8px">Last sent {{ digest.lastSentAt ? (digest.lastSentAt | date:'d MMM y HH:mm') : 'never' }} · next {{ digest.nextDueAt ? (digest.nextDueAt | date:'d MMM y HH:mm') : '—' }}</div>
                            <div class="picker" style="margin:0">
                                <button class="gbtn gbtn-primary gbtn-sm" (click)="sendDigestTest()" [disabled]="digestBusy">{{ digestBusy ? 'Working…' : 'Send me a test' }}</button>
                                <button class="gbtn gbtn-outline gbtn-sm" (click)="previewDigest()">Preview</button>
                            </div>
                        </div>
                    </div>
                    <ng-template #digestLoading><p class="hint">Loading…</p></ng-template>
                </div></div>
            </vdr-page-block>
            <vdr-page-block *ngIf="proSettings">
                <div class="card"><div class="card-block">
                    <h3 class="step-title">Deposits, approval, follow-ups and webhooks <span class="hint inline" *ngIf="!proSettings.premium">· need a licence (settings are kept)</span></h3>
                    <h4 class="step-title" style="margin-top:10px">Deposits</h4>
                    <div class="form-grid">
                        <div class="form-row"><label>Deposit on acceptance (%)</label><input class="form-input num-in" type="number" min="0" max="99" step="0.01" [(ngModel)]="ps.depositPct"><div class="hint">0 = no deposit. The customer pays the deposit, then the balance; deposit + balance = the quote total exactly.</div></div>
                        <div class="form-row"><label>Only for quotes above</label><input class="form-input" [(ngModel)]="ps.depositAbove" placeholder="GBP 1000, EUR 1200 (empty = every quote)"></div>
                    </div>
                    <h4 class="step-title" style="margin-top:10px">Discount approval</h4>
                    <div class="form-grid">
                        <div class="form-row"><label>Discount off list over (%)</label><input class="form-input num-in" type="number" min="0" max="100" step="0.01" [(ngModel)]="ps.approvalMaxPct"></div>
                        <div class="form-row"><label>Discount amount over</label><input class="form-input" [(ngModel)]="ps.approvalMaxAmount" placeholder="GBP 500, EUR 600"></div>
                        <div class="form-row"><label>Quote total over</label><input class="form-input" [(ngModel)]="ps.approvalAbove" placeholder="GBP 20000"></div>
                        <div class="form-row"><label>Approvers (admin e-mails)</label><input class="form-input" [(ngModel)]="approversText" placeholder="Empty = any SuperAdmin"></div>
                        <div class="form-row"><label>Let the preparer approve when they are the only approver</label>
                            <span class="gb-switch-group"><button class="gb-switch" role="switch" [attr.aria-checked]="ps.approvalSelfSole" [class.on]="ps.approvalSelfSole" (click)="ps.approvalSelfSole = !ps.approvalSelfSole"><span class="gb-switch-knob"></span></button></span></div>
                    </div>
                    <h4 class="step-title" style="margin-top:10px">Follow-up sequence</h4>
                    <p class="hint">Up to three extra e-mails after a quote is sent, while it is still open and unpaid. Variables as in the quote e-mail.</p>
                    <div class="form-grid" *ngFor="let f of ps.followups; let i = index">
                        <div class="form-row"><label>Step {{ i + 1 }}</label>
                            <span class="gb-switch-group"><button class="gb-switch" role="switch" [attr.aria-checked]="f.enabled" [class.on]="f.enabled" (click)="f.enabled = !f.enabled"><span class="gb-switch-knob"></span></button>
                            <span class="gb-switch-label">{{ f.enabled ? 'On' : 'Off' }}</span></span></div>
                        <div class="form-row"><label>Days after sending</label><input class="form-input num-in" type="number" min="1" max="365" [(ngModel)]="f.days"></div>
                        <div class="form-row wide"><label>Subject</label><input class="form-input" [(ngModel)]="f.subject"></div>
                        <div class="form-row wide"><label>Body</label><textarea class="form-input" rows="4" [(ngModel)]="f.body"></textarea></div>
                    </div>
                    <h4 class="step-title" style="margin-top:10px">Webhooks and team alerts</h4>
                    <p class="hint">Up to five URLs. JSON deliveries are signed: <code>X-Hulo-Signature: sha256=HMAC(secret, timestamp + "." + body)</code>. Slack and Teams take their incoming-webhook URL. Only public https/http addresses on the standard ports; failed deliveries retry with back-off.</p>
                    <div class="form-grid" *ngFor="let h of ps.webhooks; let i = index">
                        <div class="form-row wide"><label>URL {{ i + 1 }}</label>
                            <div class="picker"><input class="form-input" style="min-width:340px" [(ngModel)]="h.url" placeholder="https://hooks.slack.com/services/…">
                                <select class="form-select" [(ngModel)]="h.format"><option value="json">JSON (signed)</option><option value="slack">Slack</option><option value="teams">Microsoft Teams</option></select>
                                <button class="gbtn gbtn-outline gbtn-sm" *ngIf="h.id" (click)="testWebhook(h)" [disabled]="busy">Send test</button>
                                <button class="gbtn gbtn-outline gbtn-sm" (click)="ps.webhooks.splice(i, 1)">✕</button></div></div>
                        <div class="form-row wide"><label>Events</label>
                            <div class="picker"><label *ngFor="let ev of webhookEventKeys()" style="font-weight:normal"><input type="checkbox" [checked]="h.events.includes(ev)" (change)="toggleEvent(h, ev)"> {{ proSettings.webhookEvents[ev] }}</label></div></div>
                    </div>
                    <div class="picker"><button class="gbtn gbtn-outline gbtn-sm" *ngIf="ps.webhooks.length < 5" (click)="ps.webhooks.push({ url: '', format: 'json', events: ['quote_accepted'], enabled: true })">+ Add webhook</button></div>
                    <p class="hint" *ngIf="proSettings.webhookSecret">Signing secret: <code>{{ proSettings.webhookSecret }}</code> <a style="cursor:pointer" (click)="regenerateSecret()">Regenerate</a></p>
                    <div class="picker" style="margin-top:14px"><button class="gbtn gbtn-primary" (click)="saveProSettings()" [disabled]="busy">{{ busy ? 'Saving…' : 'Save' }}</button></div>
                    <ng-container *ngIf="webhookLog?.length">
                        <h4 class="step-title" style="margin-top:14px">Delivery log (30 days)</h4>
                        <table class="table"><thead><tr><th>When</th><th>Event</th><th>Quote</th><th>State</th><th>Tries</th><th>Result</th><th></th></tr></thead>
                            <tbody><tr *ngFor="let l of webhookLog"><td class="hint">{{ l.createdAt | date:'d MMM HH:mm' }}</td><td>{{ l.event }}</td><td>{{ l.quoteId || 'test' }}</td><td><span class="pill" [ngClass]="'st-' + l.state">{{ l.state }}</span></td><td>{{ l.attempts }}</td><td class="hint">{{ l.code || '' }} {{ l.error }}</td>
                                <td><button class="gbtn gbtn-outline gbtn-sm" *ngIf="l.state === 'failed'" (click)="retryWebhook(l)">Retry</button></td></tr></tbody></table>
                    </ng-container>
                </div></div>
            </vdr-page-block>
        </ng-container>

        <vdr-page-block *ngIf="loading"><div class="card"><div class="card-block"><p class="hint">Loading…</p></div></div></vdr-page-block>
    `,
    styles: [`        :host { display:block; color:var(--gb-strong); }
        :host {
            --gb-surface:var(--color-component-bg-100,#fafafa); --gb-surface-2:var(--color-component-bg-200,#f2f3f5);
            --gb-line:var(--color-component-border-200,#d5d8de); --gb-line-soft:var(--color-component-border-100,#e8eaee);
            --gb-strong:#3d4147; --gb-muted:#5d6470; --gb-ui-border:#79818f;
            --gb-amber:#f59e0b; --gb-amber-hover:#e18f06; --gb-amber-edge:#b45309; --gb-amber-ink:#231602;
            --gb-danger-ink:#b91c1c; --gb-ok:#10b981; --gb-warn:#f59e0b; --gb-bad:#ef4444; --gb-info:#3b82f6;
            --gb-tint-ok:color-mix(in srgb,var(--gb-ok) 10%,var(--gb-surface)); --gb-tint-warn:color-mix(in srgb,var(--gb-warn) 12%,var(--gb-surface));
            --gb-tint-bad:color-mix(in srgb,var(--gb-bad) 10%,var(--gb-surface)); --gb-tint-info:color-mix(in srgb,var(--gb-info) 10%,var(--gb-surface));
            --gb-line-ok:color-mix(in srgb,var(--gb-ok) 45%,transparent); --gb-line-warn:color-mix(in srgb,var(--gb-warn) 50%,transparent);
            --gb-line-bad:color-mix(in srgb,var(--gb-bad) 45%,transparent); --gb-line-info:color-mix(in srgb,var(--gb-info) 45%,transparent);
            --gb-shadow-1:0 1px 2px rgba(15,23,42,.06);
        }
        :host-context([data-theme='dark']) { --gb-strong:var(--color-text-100,hsl(210,16%,93%)); --gb-muted:hsl(205,14%,74%); --gb-ui-border:hsl(203,12%,50%); --gb-amber-edge:#f59e0b; --gb-danger-ink:#f87171; --gb-shadow-1:0 1px 2px rgba(0,0,0,.35); }
        .gbtn { display:inline-flex; align-items:center; justify-content:center; gap:6px; min-height:36px; padding:0 16px; border-radius:8px; font-size:13px; font-weight:600; border:1px solid transparent; background:none; cursor:pointer; color:var(--gb-strong); text-decoration:none; transition:background .12s,border-color .12s,color .12s; }
        .gbtn:disabled { opacity:.45; cursor:not-allowed; }
        .gbtn-sm { min-height:30px; padding:0 12px; font-size:12px; }
        .gbtn-primary { background:var(--gb-amber); border-color:var(--gb-amber-edge); color:var(--gb-amber-ink); box-shadow:var(--gb-shadow-1); }
        .gbtn-primary:hover:not(:disabled){ background:var(--gb-amber-hover); }
        .gbtn-outline { border-color:var(--gb-ui-border); background:var(--gb-surface); }
        .gbtn-outline:hover:not(:disabled){ border-color:var(--gb-amber-edge); background:var(--gb-surface-2); }
        .gbtn-ghost { color:var(--gb-muted); } .gbtn-ghost:hover:not(:disabled){ color:var(--gb-strong); background:var(--gb-surface-2); }
        .gbtn-hero { color:#e2e8f0; } .gbtn-hero:hover:not(:disabled){ color:#fff; background:rgba(255,255,255,.12); }
        .hulo-hero { display:flex; align-items:center; gap:18px; padding:20px 22px; border-radius:14px; background:linear-gradient(135deg,#0f1419,#1e293b); color:#fff; box-shadow:0 1px 3px rgba(15,23,42,.15),0 8px 24px rgba(15,23,42,.08); }
        .hulo-hero-logo { flex:0 0 auto; width:56px; height:56px; } .hulo-hero-logo svg { width:100%; height:100%; display:block; }
        .hulo-hero-text { flex:1; min-width:0; } .hulo-hero-title { color:#fff; font-size:22px; font-weight:700; margin:0; }
        .hulo-hero-sub { color:#cbd5e1; font-size:13px; line-height:1.5; margin:4px 0 0; max-width:720px; }
        .hulo-hero-actions { display:flex; gap:6px; }
        .card { background:var(--gb-surface); border:1px solid var(--gb-line); border-radius:12px; box-shadow:var(--gb-shadow-1); margin-bottom:16px; }
        .card-block { padding:18px 20px; }
        .row-between { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; margin-bottom:8px; }
        .step-title { font-size:15px; font-weight:700; color:var(--gb-strong); margin:0 0 4px; } .step-title small { font-weight:500; font-size:12px; color:var(--gb-muted); }
        .subsection-title { margin:20px 0 10px; font-size:11px; font-weight:700; letter-spacing:.06em; text-transform:uppercase; color:var(--gb-muted); }
        .hint { font-size:12px; color:var(--gb-muted); margin:2px 0 12px; } .hint.inline { display:inline; margin:0; }
        .mono { font-family:ui-monospace,monospace; }
        .top-bar { border-left:4px solid var(--gb-amber); }
        .chan-row { display:flex; gap:12px; align-items:center; flex-wrap:wrap; }
        .lbl { font-size:11px; font-weight:700; letter-spacing:.06em; text-transform:uppercase; color:var(--gb-muted); }
        .form-select, .form-input { padding:7px 10px; border-radius:8px; min-height:36px; border:1px solid var(--gb-ui-border); background:var(--gb-surface); color:var(--gb-strong); font-size:13px; }
        .form-select:focus, .form-input:focus { outline:none; border-color:var(--gb-amber-edge); box-shadow:0 0 0 3px color-mix(in srgb,var(--gb-amber) 30%,transparent); }
        .form-select { min-width:180px; }
        .gb-switch-group { display:inline-flex; align-items:center; gap:8px; }
        .gb-switch { position:relative; width:44px; height:24px; border-radius:999px; border:1px solid transparent; padding:0; background:var(--gb-ui-border); cursor:pointer; }
        .gb-switch.on { background:var(--gb-amber); border-color:var(--gb-amber-edge); }
        .gb-switch-knob { position:absolute; top:2px; left:2px; width:18px; height:18px; border-radius:50%; background:#fff; box-shadow:0 1px 2px rgba(15,23,42,.35); transition:transform .15s; }
        .gb-switch.on .gb-switch-knob { transform:translateX(20px); }
        .gb-switch-label { font-size:13px; font-weight:700; }
        .dirty-flag { font-size:12px; font-weight:700; color:var(--gb-amber-edge); }
        .status-sentence { margin:12px 0 0; padding:10px 14px; border-radius:8px; font-size:13px; line-height:1.5; background:var(--gb-tint-ok); border:1px solid var(--gb-line-ok); border-left-width:4px; }
        .status-sentence.status-off { background:var(--gb-surface-2); border-color:var(--gb-line); color:var(--gb-muted); }
        .tabs { display:flex; gap:4px; margin-top:14px; flex-wrap:wrap; border-top:1px solid var(--gb-line-soft); padding-top:12px; }
        .tab { display:inline-flex; align-items:center; gap:6px; padding:7px 14px; min-height:34px; border-radius:999px; border:1px solid transparent; background:none; cursor:pointer; font-size:13px; font-weight:600; color:var(--gb-muted); }
        .tab:hover { color:var(--gb-strong); background:var(--gb-surface-2); } .tab.active { background:var(--gb-amber); border-color:var(--gb-amber-edge); color:var(--gb-amber-ink); }
        .tab-count { font-size:10px; font-weight:800; min-width:16px; height:16px; padding:0 4px; border-radius:999px; display:inline-grid; place-items:center; background:color-mix(in srgb,currentColor 18%,transparent); }
        .kpi-row { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:12px; }
        .kpi { background:var(--gb-surface); border:1px solid var(--gb-line); border-radius:12px; padding:16px 18px; }
        .kpi-alert { border-color:var(--gb-line-warn); border-left:4px solid var(--gb-amber); }
        .kpi-label { font-size:11px; font-weight:700; letter-spacing:.06em; text-transform:uppercase; color:var(--gb-muted); }
        .kpi-num { margin-top:6px; font-size:26px; font-weight:700; color:var(--gb-strong); font-variant-numeric:tabular-nums; }
        .kpi-sub { margin-top:4px; font-size:12px; color:var(--gb-muted); }
        .form-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(240px,1fr)); gap:12px 18px; }
        .form-row label { display:block; font-size:12px; font-weight:700; color:var(--gb-strong); margin-bottom:4px; } .form-row label small { font-weight:500; color:var(--gb-muted); }
        .form-row .form-input, .form-row .form-select { width:100%; }
        .rating-box { display:flex; align-items:center; gap:16px; flex-wrap:wrap; }
        .stars { font-size:22px; letter-spacing:2px; } .star { color:#dcdce6; } .star.on { color:#00b67a; }
        .table { width:100%; border-collapse:collapse; font-size:13px; }
        .table th { text-align:left; font-size:11px; font-weight:700; letter-spacing:.05em; text-transform:uppercase; color:var(--gb-muted); padding:8px 10px; border-bottom:1px solid var(--gb-line); }
        .table td { padding:9px 10px; border-bottom:1px solid var(--gb-line-soft); color:var(--gb-strong); }
        .table .num-col { text-align:right; }
        .pill { font-size:11px; font-weight:700; padding:2px 9px; border-radius:999px; border:1px solid var(--gb-line); background:var(--gb-surface-2); }
        .st-sent { background:var(--gb-tint-ok); border-color:var(--gb-line-ok); } .st-skipped { background:var(--gb-tint-info); border-color:var(--gb-line-info); } .st-failed { background:var(--gb-tint-bad); border-color:var(--gb-line-bad); }
        .picker { display:flex; gap:8px; align-items:center; flex-wrap:wrap; margin-bottom:12px; }
        .form-row { margin-bottom:14px; }
        .mini-chip { font-size:11px; font-weight:600; padding:2px 7px; border-radius:5px; background:var(--gb-surface); border:1px solid var(--gb-line-warn); color:var(--gb-strong); }
        .mini-chip.custom { border-color:var(--gb-line-info); }
        .chip-x { display:inline-grid; place-items:center; min-width:22px; min-height:22px; border-radius:999px; background:none; border:0; cursor:pointer; font-size:15px; color:var(--gb-muted); }
        .chip-x:hover { color:var(--gb-danger-ink); background:var(--gb-tint-bad); }
        .rte { border:1px solid var(--gb-line); border-radius:10px; overflow:hidden; background:var(--gb-surface); }
        .rte-head { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:6px 8px; background:var(--gb-surface-2); border-bottom:1px solid var(--gb-line); flex-wrap:wrap; }
        .rte-toolbar { display:flex; gap:2px; flex-wrap:wrap; }
        .rte-btn { min-width:30px; height:30px; padding:0 8px; border:1px solid transparent; background:none; border-radius:6px; cursor:pointer; color:var(--gb-strong); font-size:14px; }
        .rte-btn:hover { background:var(--gb-surface); border-color:var(--gb-line); }
        .rte-viewtoggle { display:inline-flex; border:1px solid var(--gb-ui-border); border-radius:999px; overflow:hidden; }
        .rte-tab { padding:4px 12px; border:0; background:none; cursor:pointer; font-size:11px; font-weight:700; color:var(--gb-muted); }
        .rte-tab.active { background:var(--gb-amber); color:var(--gb-amber-ink); }
        .rte-vars { display:flex; align-items:center; gap:6px; flex-wrap:wrap; padding:8px 10px; border-bottom:1px solid var(--gb-line-soft); background:var(--gb-surface); }
        .rte-varlabel { font-size:11px; font-weight:700; color:var(--gb-muted); text-transform:uppercase; letter-spacing:.05em; }
        .rte-chip { font-size:12px; font-weight:600; padding:3px 10px; border-radius:999px; background:var(--gb-tint-info); border:1px solid var(--gb-line-info); color:var(--gb-strong); cursor:grab; user-select:none; }
        .rte-chip:hover { border-color:var(--gb-amber-edge); }
        .rte-editor { min-height:240px; max-height:520px; overflow:auto; margin:12px; padding:16px 18px; background:#fff; color:#0f172a; caret-color:#0f172a; border-radius:8px; box-shadow:0 1px 3px rgba(15,23,42,.14); font-family:Arial,Helvetica,sans-serif; font-size:14px; line-height:1.6; outline:none; }
        :host-context([data-theme='dark']) .rte-editor { box-shadow:0 2px 14px rgba(0,0,0,.5); }
        .rte-editor ::selection { background:#b3d4fc; color:#0f172a; }
        .rte-editor:focus { box-shadow:inset 0 0 0 2px color-mix(in srgb,var(--gb-amber) 30%,transparent); }
        .rte-editor p, .rte-editor li, .rte-editor h1, .rte-editor h2, .rte-editor h3, .rte-editor h4, .rte-editor div, .rte-editor span, .rte-editor strong, .rte-editor em, .rte-editor td, .rte-editor th, .rte-editor blockquote, .rte-editor ul, .rte-editor ol { color: inherit; }
        .rte-editor img { max-width:100%; height:auto; }
        .rte-editor blockquote { border-left:3px solid #cbd5e1; margin:0 0 12px; padding:2px 0 2px 14px; color:#475569; }
        .rte-sep { display:inline-block; width:1px; height:20px; background:var(--gb-line); margin:0 3px; vertical-align:middle; }
        .rte-select { height:30px; border:1px solid var(--gb-line); border-radius:6px; background:var(--gb-surface); color:var(--gb-strong); font-size:12px; padding:0 4px; cursor:pointer; }
        .rte-color { position:relative; overflow:hidden; display:inline-grid; place-items:center; }
        .rte-color input[type=color] { position:absolute; inset:0; width:100%; height:100%; opacity:0; cursor:pointer; border:0; padding:0; }
        .rte-editor h2 { font-size:18px; margin:0 0 8px; } .rte-editor a { color:#00b67a; }
        .rte-source { width:100%; border:0; padding:14px 16px; background:var(--gb-surface); color:var(--gb-strong); font-family:ui-monospace,monospace; font-size:12px; line-height:1.5; outline:none; resize:vertical; }
        .tpl-preview { margin-top:14px; padding:16px 18px; border-radius:10px; border:1px dashed var(--gb-ui-border); background:#fff; color:#0f172a; font-size:13px; }
        .tpl-preview-subject { font-weight:700; margin-bottom:10px; padding-bottom:8px; border-bottom:1px solid var(--gb-line); }
        .save-bar { position:sticky; bottom:12px; z-index:5; display:flex; align-items:center; gap:10px; padding:12px 16px; border-radius:12px; background:var(--gb-surface); border:1px solid var(--gb-line); box-shadow:var(--gb-shadow-1); }
        .save-bar.is-dirty { border-color:var(--gb-amber-edge); box-shadow:0 8px 24px rgba(15,23,42,.18); }
        .save-msg { display:inline-flex; align-items:center; gap:8px; font-size:13px; font-weight:600; } .save-msg.quiet { color:var(--gb-muted); font-weight:500; }
        .save-dot { width:8px; height:8px; border-radius:50%; background:var(--gb-amber); box-shadow:0 0 0 3px color-mix(in srgb,var(--gb-amber) 25%,transparent); }
        .save-spacer { flex:1; }
        .cust-results { border:1px solid var(--gb-line); border-radius:10px; overflow:hidden; margin-bottom:12px; }
        .cust-row { display:flex; align-items:center; gap:12px; padding:10px 14px; }
        .cust-row + .cust-row { border-top:1px solid var(--gb-line-soft); }
        .cust-row:hover { background:var(--gb-surface-2); }
        .cust-info { flex:1; display:flex; flex-direction:column; gap:2px; min-width:0; }
        .cust-info strong { font-size:13px; } .cust-info .hint { margin:0; }
        .update-banner { display:flex; gap:12px; align-items:center; justify-content:space-between; flex-wrap:wrap; padding:12px 16px; border-radius:10px; font-size:13px; background:var(--gb-tint-warn); border:1px solid var(--gb-line-warn); }
        .update-banner .actions { display:flex; gap:6px; }
        .upd-cmd { font-family: monospace; font-size: 12px; background: rgba(0,0,0,.06); padding: 2px 6px; border-radius: 5px; }
        :host-context([data-theme='dark']) .upd-cmd { background: rgba(255,255,255,.1); }
        .eval-actions { align-items:center; }
        .eval-email { padding:5px 9px; border:1px solid var(--gb-ui-border); border-radius:7px; font-size:12.5px; min-width:190px; background:#fff; color:#0f172a; }
        .eval-ok { font-size:12.5px; color:var(--gb-strong); font-weight:600; }
        .premium-line { margin-top:6px; font-size:12px; color:var(--gb-muted); }
        .sofar-line { margin-top:4px; font-size:12.5px; font-weight:600; color:var(--gb-strong); }
        .licence-notice { margin-top:8px; padding:10px 14px; border-radius:8px; font-size:13px; line-height:1.5; background:var(--gb-tint-warn); border:1px solid var(--gb-line-warn); border-left:4px solid var(--gb-amber); color:var(--gb-strong); }
        .setup-card { border-left:4px solid var(--gb-amber); }
        .setup-hide { font-size:12px; color:var(--gb-muted); cursor:pointer; text-decoration:underline; text-underline-offset:2px; }
        .setup-item { display:flex; align-items:flex-start; gap:12px; padding:9px 0; border-top:1px solid var(--gb-line-soft); }
        .setup-item:first-of-type { border-top:0; }
        .setup-dot { flex:0 0 auto; width:12px; height:12px; margin-top:4px; border-radius:50%; background:var(--gb-ui-border); }
        .setup-dot.on { background:var(--gb-ok); box-shadow:0 0 0 3px color-mix(in srgb,var(--gb-ok) 25%,transparent); }
        .setup-text { flex:1; min-width:0; font-size:13px; } .setup-text .hint { margin-bottom:0; }
        .setup-actions { display:flex; gap:12px; flex-wrap:wrap; align-items:center; }
        .setup-link { font-size:12.5px; font-weight:600; color:var(--gb-strong); cursor:pointer; text-decoration:underline; text-underline-offset:2px; white-space:nowrap; }
        .hulo-help-btn clr-icon { margin-right:2px; }
        .hulo-help-drawer { background:var(--gb-tint-warn); border:1px solid var(--gb-line-warn); border-radius:12px; padding:20px 22px; color:var(--gb-strong); }
        .hulo-help-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(220px,1fr)); gap:16px; }
        .hulo-help-card { background:var(--gb-surface); border-radius:10px; padding:16px; border:1px solid var(--gb-line); }
        .hulo-help-num { width:24px; height:24px; border-radius:999px; background:var(--gb-amber); color:var(--gb-amber-ink); font-weight:800; font-size:13px; display:grid; place-items:center; margin-bottom:8px; }
        .hulo-help-card h4 { margin:0 0 4px; font-size:14px; color:var(--gb-strong); }
        .hulo-help-card p { margin:0; font-size:13px; line-height:1.5; color:var(--gb-muted); }
        .hulo-help-links { margin-top:16px; padding-top:14px; border-top:1px solid var(--gb-line-warn); display:flex; gap:18px; flex-wrap:wrap; font-size:13px; }
        .hulo-help-links a { color:var(--gb-strong); text-decoration:underline; text-underline-offset:2px; font-weight:600; }

    .row-click { cursor: pointer; }
    .row-click:hover td { background: var(--color-component-bg-200, #f8fafc); }
    .num { text-align: right; white-space: nowrap; }
    .num-in { max-width: 110px; }
    .pn-in { max-width: 150px; }
    .pn-cust { opacity: 0.8; }
    .form-row.wide { grid-column: 1 / -1; }
    .dropdown { position: absolute; top: 100%; left: 0; z-index: 30; min-width: 380px; background: var(--color-component-bg-100, #fff); border: 1px solid var(--color-component-border-200, #e5e7eb); border-radius: 8px; box-shadow: 0 8px 22px rgba(15,20,25,.12); max-height: 300px; overflow-y: auto; }
    .dropdown-item { padding: 9px 13px; cursor: pointer; }
    .dropdown-item:hover { background: var(--color-component-bg-200, #f1f5f9); }
    .totals-preview { display: flex; gap: 18px; justify-content: flex-end; align-items: baseline; padding: 10px 4px; font-size: 14px; }
    .totals-preview strong { font-size: 17px; }
    .st-accepted, .st-converted { background: #ecfdf5; color: #047857; }
    .st-sent, .st-viewed { background: #eff6ff; color: #1d4ed8; }
    .st-draft { background: #f1f5f9; color: #475569; }
    .st-requested { background: #fff7ed; color: #c2410c; border-color: #fdba74; }
    .kpi.kpi-alert { border-color: #fdba74; background: #fff7ed; cursor: pointer; }
    .refs-box { margin-top:10px; padding:8px 0; font-size:13px; }
    .offer-pill { background:#eff6ff; color:#1d4ed8; border-color:#bfdbfe; margin-right:4px; }
    .request-box { margin-top:10px; padding:10px 14px; border-radius:8px; background:#fff7ed; border:1px solid #fdba74; border-left-width:4px; font-size:13px; line-height:1.5; white-space:pre-wrap; }
    .st-declined, .st-expired, .st-cancelled { background: #fef2f2; color: #b91c1c; }
    .wiz-head { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; margin-bottom: 14px; }
    .wiz-steps { display: flex; gap: 6px; flex-wrap: wrap; }
    .wiz-step { display: inline-flex; align-items: center; gap: 7px; border: 1px solid var(--color-component-border-200, #e2e8f0); background: transparent; border-radius: 999px; padding: 6px 14px 6px 7px; cursor: pointer; font-size: 13px; color: var(--color-text-200, #475569); }
    .wiz-step.active { border-color: var(--color-primary-500, #1d4ed8); color: var(--color-primary-600, #1d4ed8); font-weight: 600; }
    .wiz-step.done { color: #047857; }
    .wiz-step.locked { opacity: .45; cursor: not-allowed; }
    .wiz-dot { display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; border-radius: 50%; background: var(--color-component-bg-200, #f1f5f9); font-size: 12px; font-weight: 700; }
    .wiz-step.active .wiz-dot { background: var(--color-primary-500, #1d4ed8); color: #fff; }
    .wiz-step.done .wiz-dot { background: #ecfdf5; color: #047857; }
    .wiz-footer { display: flex; align-items: center; gap: 10px; margin-top: 18px; padding-top: 14px; border-top: 1px solid var(--color-component-border-100, #f1f5f9); }
    .review-card { border: 1px solid var(--color-component-border-200, #e2e8f0); border-radius: 12px; padding: 16px 18px; }
    .review-head { display: flex; justify-content: space-between; gap: 16px; margin-bottom: 10px; }
    .swatch { width: 26px; height: 26px; border-radius: 8px; border: 2px solid transparent; cursor: pointer; padding: 0; }
    .swatch.on { border-color: var(--color-primary-500, #1d4ed8); box-shadow: 0 0 0 2px rgba(29,78,216,.25); }
    `],
})
export class QuotationsComponent implements OnInit, OnDestroy {
    loading = true;
    busy = false;
    meta: any = null;
    tab: Tab = 'quotes';

    configs: any[] = [];
    cfg: any = null;
    cfgIdx = 0;

    list: any = null;
    stats: any = null;
    detail: any = null;
    /** Inline editor for the customer's PO and VAT numbers on the open quote. */
    refsEdit = { open: false, poNumber: '', customerVatNumber: '' };
    filterStatus = 'all';
    search = '';
    page = 1;
    statuses = ['requested', 'draft', 'sent', 'viewed', 'accepted', 'declined', 'expired', 'converted', 'cancelled'];

    editing: any = this.blankQuote();
    step = 1;
    wizSteps = ['Customer', 'Items', 'Pricing', 'Review & send'];
    vatOptions = [
        { value: 20, label: '20% — UK standard' },
        { value: 5, label: '5% — UK reduced' },
        { value: 0, label: '0% — zero-rated / export' },
        { value: -1, label: 'Custom…' },
    ];
    vatPresets = [0, 5, 20];
    validityOptions = [
        { value: 7, label: '7 days' }, { value: 14, label: '14 days' }, { value: 30, label: '30 days' },
        { value: 60, label: '60 days' }, { value: 90, label: '90 days' }, { value: -1, label: 'Custom…' },
    ];
    validityPresets = [7, 14, 30, 60, 90];
    /** Last-chance price: how many days before expiry (1–30). */
    offerDayOptions = Array.from({ length: 30 }, (_, i) => i + 1);
    /** In the editor, what the discount of a quote with a last-chance price holds ('' for other quotes). */
    editOffer = '';
    currencyOptions = ['GBP', 'USD', 'EUR', 'AUD', 'CAD'];
    accentSwatches = ['#1d4ed8', '#0f766e', '#b45309', '#be123c', '#6d28d9', '#0f1419'];
    templateVars = ['{{customerName}}', '{{reference}}', '{{total}}', '{{validUntil}}', '{{quoteUrl}}', '{{staffName}}', '{{businessName}}', '{{poNumber}}', '{{vatNumber}}'];
    vatCustom = false;
    validityCustom = false;

    vatChoice(v: number) { return this.vatCustom ? -1 : (this.vatPresets.includes(Number(v)) ? Number(v) : -1); }
    setVat(v: number) {
        if (v === -1) { this.vatCustom = true; return; }
        this.vatCustom = false; this.editing.vatRate = v;
    }
    daysChoice(v: number) { return this.validityCustom ? -1 : (this.validityPresets.includes(Number(v)) ? Number(v) : -1); }
    setValidity(v: number) {
        if (v === -1) { this.validityCustom = true; return; }
        this.validityCustom = false; this.editing.validityDays = v;
    }
    insertVar(v: string) {
        if (!v || !this.cfg) return;
        this.cfg.emailBody = (this.cfg.emailBody || '') + (this.cfg.emailBody?.endsWith(' ') ? '' : ' ') + v;
    }
    variantSearch = '';
    variantResults: any[] = [];
    customerSearch = '';
    customerResults: any[] = [];
    staffSearch = '';
    staffResults: any[] = [];
    me: any = null;
    commentText = '';
    private searchTimer: any = null;
    private custTimer: any = null;
    private staffTimer: any = null;

    updateDismissed = false;
    updating = false;
    updateProgress = 'Updating…';
    cmdCopied = false;
    linkCopied = false;
    remindEmail = '';
    remindMeSending = false;
    remindMeSent = false;
    licenceKeyInput = '';
    activating = false;

    /** Help drawer toggle. Rendered right under the hero when true. */
    helpOpen = false;

    // Set-up checklist (GET /quotations/setup) — hidden via localStorage once complete.
    setup: any = null;
    /** "Hide" collapses the card for this visit; the stored flag only keeps it
     *  away while every item stays done — an undone item brings it back. */
    private setupHiddenNow = false;

    // 0.9.0: payment, approval, templates, reports, premium settings.
    payment: any = null;
    approval: any = null;
    approvalComment = '';
    depositEdit: { mode: string; pct: number | null } = { mode: '', pct: null };
    templates: any[] = [];
    monthly: any = null;
    sales: any = null;
    salesError = '';
    reportFrom = '';
    reportTo = '';
    proSettings: any = null;
    ps: any = null;
    approversText = '';
    webhookLog: any[] = [];

    // Weekly report card (Settings tab).
    digest: any = null;
    digestRecipient = '';
    digestBusy = false;

    constructor(private http: HttpClient, private notify: NotificationService, private cdr: ChangeDetectorRef) {}

    ngOnInit() {
        this.checkClaim(false);
        this.reloadAll();
        this.http.get<any>('/quotations/staff/me').subscribe({ next: m => { this.me = m?.email ? m : null; }, error: () => undefined });
    }

    reloadAll() {
        this.loading = true;
        this.http.get<any>('/quotations/meta').subscribe({ next: m => { this.meta = m; this.cdr.markForCheck(); }, error: () => undefined });
        this.http.get<any[]>('/quotations/config').subscribe({
            next: cs => {
                this.configs = cs || [];
                this.cfg = this.configs[this.cfgIdx] || this.configs[0] || null;
                this.loading = false;
                this.loadList();
                this.loadStats();
                this.loadSetup();
                this.loadDigest();
                this.cdr.markForCheck();
            },
            error: () => { this.loading = false; this.notify.error('Could not load quotation config'); this.cdr.markForCheck(); },
        });
    }

    go(t: Tab) {
        this.tab = t;
        if (t === 'reports') { this.loadMonthly(); if (this.meta?.tier !== 'free') this.loadSales(); }
        if (t === 'templates') this.loadTemplates();
        if (t === 'settings') { this.loadProSettings(); this.loadWebhookLog(); }
    }

    // ── money per currency (never summed across currencies) ─────────────
    moneyMap(m: any): string {
        const parts = Object.entries(m || {}).filter(([, v]) => Number(v)).map(([c, v]) => this.money(Number(v), c));
        return parts.length ? parts.join(' + ') : this.money(0, this.cfg?.currency || 'GBP');
    }
    sourceLabel(s: string): string {
        return ({ form: 'Request form', product: 'Product page', cart: 'Basket', calculator: 'Calculator', other: 'Other storefront requests', manual: 'Made by staff' } as any)[s] || s;
    }

    // ── payment, deposit, approval on the quote screen ──────────────────
    loadQuoteExtras(id: number) {
        this.http.get<any>(`/quotations/quotes/${id}/payment`).subscribe({ next: p => { this.payment = p; this.depositEdit = { mode: p?.override?.mode || '', pct: p?.override?.pct || null }; this.cdr.markForCheck(); }, error: () => { this.payment = null; } });
        this.http.get<any>(`/quotations/quotes/${id}/approval`).subscribe({ next: a => { this.approval = a; this.cdr.markForCheck(); }, error: () => { this.approval = null; } });
        if (!this.proSettings) this.loadProSettings();
    }
    depositEditable(q: any): boolean {
        if (!this.proSettings?.premium || this.payment?.payUrl || this.payment?.deposit) return false;
        if (!['requested', 'draft', 'sent', 'viewed', 'accepted'].includes(q.status)) return false;
        return Number(this.proSettings?.settings?.depositPct || 0) > 0 || !!this.depositEdit.mode;
    }
    approvalLabel(): string {
        return ({ needed: 'needed before sending', pending: 'waiting for an approver', approved: 'approved', rejected: 'rejected', stale: 'the quote changed: approval needed again' } as any)[this.approval?.status] || this.approval?.status || '';
    }
    private act(url: string, body: any, ok: string, q: any, what: string) {
        this.busy = true;
        this.http.post<any>(url, body).subscribe({
            next: () => { this.busy = false; if (ok) this.notify.success(ok); this.openQuote(q.id); this.loadList(); },
            error: e => { this.busy = false; this.notify.error(this.errMsg(e, what)); this.cdr.markForCheck(); },
        });
    }
    markSent(q: any) { this.act(`/quotations/quotes/${q.id}/mark-sent`, {}, `Quote ${q.reference} is open for the customer`, q, 'Marking as sent'); }
    createPayLink(q: any) { this.act(`/quotations/quotes/${q.id}/pay-link`, { email: confirm('E-mail the pay link to the customer now?') }, 'Pay link created', q, 'Creating the pay link'); }
    emailPayLink(q: any) { this.act(`/quotations/quotes/${q.id}/pay-link/email`, {}, 'Pay link e-mailed', q, 'E-mailing the pay link'); }
    balance(q: any) { this.act(`/quotations/quotes/${q.id}/balance`, { email: true }, 'Balance link e-mailed', q, 'The balance link'); }
    saveDeposit(q: any) { this.act(`/quotations/quotes/${q.id}/deposit`, { mode: this.depositEdit.mode, pct: this.depositEdit.pct }, 'Deposit saved', q, 'Saving the deposit'); }
    requestApproval(q: any) { this.act(`/quotations/quotes/${q.id}/approval/request`, {}, 'Approval requested', q, 'Requesting approval'); }
    decide(q: any, decision: 'approve' | 'reject') {
        this.act(`/quotations/quotes/${q.id}/approval/decide`, { decision, comment: this.approvalComment }, decision === 'approve' ? 'Approved' : 'Rejected', q, 'Discount approval');
        this.approvalComment = '';
    }
    previewPage(q: any) { window.open(`/quotations/quotes/${q.id}/page`, '_blank'); }
    openPdf(q: any) { window.open(`/quotations/quotes/${q.id}/pdf`, '_blank'); }
    saveAsTemplate(q: any) {
        const name = prompt('Template name', q.reference);
        if (name === null) return;
        this.act(`/quotations/quotes/${q.id}/save-template`, { name }, 'Template saved', q, 'Saving the template');
    }

    // ── templates ───────────────────────────────────────────────────────
    loadTemplates() {
        this.http.get<any>('/quotations/templates').subscribe({ next: r => { this.templates = r?.items || []; this.cdr.markForCheck(); }, error: () => undefined });
    }
    newFromTemplate(t: any) {
        this.busy = true;
        this.http.post<any>(`/quotations/templates/${t.id}/new-quote`, { channelId: this.cfg?.channelId || 1 }).subscribe({
            next: q => { this.busy = false; this.notify.success(`Draft ${q.reference} created from "${t.name}"`); this.edit(q); this.cdr.markForCheck(); },
            error: e => { this.busy = false; this.notify.error(this.errMsg(e, 'Quote templates')); this.cdr.markForCheck(); },
        });
    }
    renameTemplate(t: any) {
        const name = prompt('New name', t.name);
        if (!name) return;
        this.http.put<any>(`/quotations/templates/${t.id}`, { name }).subscribe({ next: () => this.loadTemplates(), error: e => this.notify.error(this.errMsg(e, 'Quote templates')) });
    }
    deleteTemplate(t: any) {
        if (!confirm(`Delete template "${t.name}"?`)) return;
        this.http.delete<any>(`/quotations/templates/${t.id}`).subscribe({ next: () => this.loadTemplates(), error: e => this.notify.error(this.errMsg(e, 'Quote templates')) });
    }

    // ── reports ─────────────────────────────────────────────────────────
    loadMonthly() {
        this.http.get<any>('/quotations/reports/monthly').subscribe({ next: r => { this.monthly = r; this.cdr.markForCheck(); }, error: () => undefined });
    }
    private reportParams(): any {
        const p: any = {};
        if (this.reportFrom) p.from = this.reportFrom;
        if (this.reportTo) p.to = this.reportTo;
        return p;
    }
    loadSales() {
        this.salesError = '';
        this.http.get<any>('/quotations/reports/sales', { params: this.reportParams() }).subscribe({
            next: r => { this.sales = r; this.reportFrom = r.from; this.reportTo = r.to; this.cdr.markForCheck(); },
            error: e => { this.sales = null; this.salesError = this.errMsg(e, 'Sales reports'); this.cdr.markForCheck(); },
        });
    }
    downloadCsv() {
        const p = new URLSearchParams(this.reportParams()).toString();
        window.open(`/quotations/reports/sales-csv${p ? '?' + p : ''}`, '_blank');
    }

    // ── premium settings ────────────────────────────────────────────────
    loadProSettings() {
        this.http.get<any>('/quotations/pro/settings').subscribe({
            next: r => { this.proSettings = r; this.ps = JSON.parse(JSON.stringify(r.settings)); this.approversText = (r.settings.approvers || []).join(', '); this.cdr.markForCheck(); },
            error: () => undefined,
        });
    }
    webhookEventKeys(): string[] { return Object.keys(this.proSettings?.webhookEvents || {}); }
    toggleEvent(h: any, ev: string) { h.events = h.events.includes(ev) ? h.events.filter((x: string) => x !== ev) : [...h.events, ev]; }
    saveProSettings() {
        this.busy = true;
        const body = { ...this.ps, approvers: this.approversText.split(/[\s,;]+/).filter(Boolean), webhooks: (this.ps.webhooks || []).filter((h: any) => (h.url || '').trim()) };
        this.http.post<any>('/quotations/pro/settings', body).subscribe({
            next: r => {
                this.busy = false;
                if (r.errors?.length) this.notify.error(r.errors.join(' ')); else this.notify.success('Saved');
                this.loadProSettings();
            },
            error: e => { this.busy = false; this.notify.error(this.errMsg(e, 'Saving')); this.cdr.markForCheck(); },
        });
    }
    testWebhook(h: any) {
        this.busy = true;
        this.http.post<any>(`/quotations/webhooks/${h.id}/test`, {}).subscribe({
            next: r => { this.busy = false; r?.state === 'sent' ? this.notify.success(`Test delivered (HTTP ${r.code})`) : this.notify.error(`Test failed: ${r?.error || r?.state}`); this.loadWebhookLog(); },
            error: e => { this.busy = false; this.notify.error(this.errMsg(e, 'Webhooks')); this.cdr.markForCheck(); },
        });
    }
    loadWebhookLog() {
        this.http.get<any>('/quotations/webhooks/log').subscribe({ next: r => { this.webhookLog = r?.items || []; this.cdr.markForCheck(); }, error: () => undefined });
    }
    retryWebhook(l: any) {
        this.http.post<any>(`/quotations/webhooks/log/${l.id}/retry`, {}).subscribe({ next: () => setTimeout(() => this.loadWebhookLog(), 1500), error: e => this.notify.error(this.errMsg(e, 'Webhooks')) });
    }
    regenerateSecret() {
        if (!confirm('Regenerate the signing secret? Receivers must be updated with the new one.')) return;
        this.http.post<any>('/quotations/webhooks/secret/regenerate', {}).subscribe({ next: () => this.loadProSettings(), error: e => this.notify.error(this.errMsg(e, 'Webhooks')) });
    }

    /** 402 / licence errors read as one sentence; everything else as the server's message. */
    errMsg(e: any, what: string): string {
        const code = e?.error?.error;
        if (e?.status === 402 || ['licence-required', 'licence_required', 'premium-feature'].includes(code)) {
            return `${what} needs a licence — start the free trial or activate a key at the top of this page.`;
        }
        return e?.error?.message || e?.error?.reason || (typeof code === 'string' ? code : '') || `${what} failed`;
    }

    soFarLine(): string {
        return (this.meta?.recentStats || []).map((s: any) => `${s.value} ${s.label}`).join(' · ');
    }

    // ── set-up checklist ────────────────────────────────────────────────
    loadSetup() {
        this.http.get<any>('/quotations/setup').subscribe({ next: s => { this.setup = s; this.cdr.markForCheck(); }, error: () => undefined });
    }
    setupDone(): number { return (this.setup?.items || []).filter((i: any) => i.done).length; }
    /** Shown while an item is open (even if hidden earlier); gone once complete. */
    setupVisible(): boolean {
        if (!this.setup?.items?.length || this.setup.complete) return false;
        return !this.setupHiddenNow;
    }
    hideSetup() {
        this.setupHiddenNow = true;
        try { localStorage.setItem('hulo-vendure-plugin-quotations-setup-hidden', '1'); } catch { /* private mode */ }
    }
    setupGo(it: any) {
        if (it.tab === 'editor') { this.newQuote(); return; }
        if (it.tab === 'settings') { this.go('settings'); return; }
        if (it.url) window.open(it.url, '_blank', 'noopener');
    }
    dismissSetup(it: any) {
        this.http.post<any>('/quotations/setup/dismiss', { key: it.key }).subscribe({
            next: s => { this.setup = s; this.cdr.markForCheck(); },
            error: e => { this.notify.error(this.errMsg(e, 'Dismissing the item')); this.cdr.markForCheck(); },
        });
    }

    // ── weekly report ───────────────────────────────────────────────────
    loadDigest() {
        this.http.get<any>('/quotations/digest/settings').subscribe({
            next: d => { this.digest = d; this.digestRecipient = d?.recipient || ''; this.cdr.markForCheck(); },
            error: () => undefined,
        });
    }
    private saveDigest(patch: any) {
        this.digestBusy = true;
        this.http.post<any>('/quotations/digest/settings', patch).subscribe({
            next: d => { this.digestBusy = false; this.digest = d; this.digestRecipient = d?.recipient || ''; this.notify.success('Weekly report settings saved'); this.cdr.markForCheck(); },
            error: e => { this.digestBusy = false; this.notify.error(this.errMsg(e, 'Saving the weekly report settings')); this.cdr.markForCheck(); },
        });
    }
    toggleDigest() { if (this.digest) this.saveDigest({ enabled: !this.digest.enabled }); }
    saveDigestRecipient() { this.saveDigest({ recipient: (this.digestRecipient || '').trim() || null }); }
    sendDigestTest() {
        this.digestBusy = true;
        const to = (this.digestRecipient || '').trim() || this.me?.email || '';
        this.http.post<any>('/quotations/digest/send-test', to ? { to } : {}).subscribe({
            next: r => {
                this.digestBusy = false;
                if (r?.sent) this.notify.success(`Test report sent to ${r.to}`);
                else this.notify.error(r?.reason === 'no-recipient' ? 'No recipient — enter an address or add a notify address above' : (r?.reason || 'Could not send the test report'));
                this.cdr.markForCheck();
            },
            error: e => { this.digestBusy = false; this.notify.error(this.errMsg(e, 'Sending the test report')); this.cdr.markForCheck(); },
        });
    }
    previewDigest() { window.open('/quotations/digest/preview', '_blank'); }

    // ── list / detail ───────────────────────────────────────────────────
    loadList() {
        const params: any = { status: this.filterStatus, page: this.page };
        if (this.search) params.q = this.search;
        this.http.get<any>('/quotations/quotes', { params }).subscribe({
            next: l => { this.list = l; this.cdr.markForCheck(); },
            error: () => undefined,
        });
    }

    loadStats() {
        this.http.get<any>('/quotations/stats').subscribe({ next: s => { this.stats = s; this.cdr.markForCheck(); }, error: () => undefined });
    }

    maxPage() { return this.list ? Math.max(1, Math.ceil(this.list.totalItems / this.list.perPage)) : 1; }

    openQuote(id: number) {
        this.http.get<any>(`/quotations/quotes/${id}`).subscribe({
            next: q => { this.detail = q; this.refsEdit.open = false; this.loadQuoteExtras(id); this.cdr.markForCheck(); },
            error: () => this.notify.error('Could not load the quote'),
        });
    }

    openRefs(q: any) {
        this.refsEdit = { open: true, poNumber: q.poNumber || '', customerVatNumber: q.customerVatNumber || '' };
    }

    saveRefs(q: any) {
        this.busy = true;
        this.http.post<any>(`/quotations/quotes/${q.id}/references`, { poNumber: this.refsEdit.poNumber, customerVatNumber: this.refsEdit.customerVatNumber }).subscribe({
            next: () => { this.busy = false; this.notify.success('Customer references saved'); this.openQuote(q.id); this.loadList(); },
            error: e => { this.busy = false; this.notify.error(this.errMsg(e, 'Saving the customer references')); this.cdr.markForCheck(); },
        });
    }

    isEditable(q: any) { return ['requested', 'draft', 'sent', 'viewed'].includes(q.status); }
    canSend(q: any) { return ['requested', 'draft', 'sent', 'viewed'].includes(q.status) && q.customerEmail; }
    apiBase(): string { return (typeof window !== 'undefined' ? window.location.origin : ''); }
    openRequests(): number { return Number(this.stats?.requests?.open || 0); }
    showRequests() { this.filterStatus = 'requested'; this.page = 1; this.loadList(); }

    send(q: any) {
        this.busy = true;
        this.http.post<any>(`/quotations/quotes/${q.id}/send`, {}).subscribe({
            next: () => { this.busy = false; this.notify.success(`Quote ${q.reference} sent to ${q.customerEmail}`); this.openQuote(q.id); this.loadList(); this.loadStats(); this.loadSetup(); },
            error: e => { this.busy = false; this.notify.error(this.errMsg(e, 'Sending the quote')); this.cdr.markForCheck(); },
        });
    }

    convert(q: any) {
        this.busy = true;
        this.http.post<any>(`/quotations/quotes/${q.id}/convert`, {}).subscribe({
            next: r => { this.busy = false; this.notify.success(`Draft order ${r.orderCode || r.orderId} created`); this.openQuote(q.id); this.loadList(); },
            error: e => { this.busy = false; this.notify.error(this.errMsg(e, 'Converting the quote to an order')); this.cdr.markForCheck(); },
        });
    }

    cancel(q: any) {
        if (!confirm(`Withdraw quote ${q.reference}? The customer link stops working.`)) return;
        this.busy = true;
        this.http.post<any>(`/quotations/quotes/${q.id}/cancel`, {}).subscribe({
            next: () => { this.busy = false; this.openQuote(q.id); this.loadList(); },
            error: e => { this.busy = false; this.notify.error(e?.error?.error || 'Could not withdraw'); },
        });
    }

    removeQuote(q: any) {
        if (!confirm(`Delete draft ${q.reference}? This cannot be undone.`)) return;
        this.busy = true;
        this.http.delete<any>(`/quotations/quotes/${q.id}`).subscribe({
            next: () => { this.busy = false; this.detail = null; this.loadList(); },
            error: e => { this.busy = false; this.notify.error(e?.error?.error || 'Could not delete'); },
        });
    }

    duplicate(q: any) {
        this.busy = true;
        this.http.post<any>(`/quotations/quotes/${q.id}/duplicate`, {}).subscribe({
            next: d => { this.busy = false; this.notify.success(`Duplicated as ${d.reference}`); this.loadList(); this.openQuote(d.id); },
            error: () => { this.busy = false; this.notify.error('Could not duplicate'); },
        });
    }

    copyLink(q: any) {
        navigator.clipboard?.writeText(q.publicUrl).then(() => {
            this.linkCopied = true; this.cdr.markForCheck();
            setTimeout(() => { this.linkCopied = false; this.cdr.markForCheck(); }, 2000);
        });
    }

    // ── editor ──────────────────────────────────────────────────────────
    blankQuote(): any {
        return {
            channelId: 1, customerName: '', customerEmail: '', customerCompany: '', customerPhone: '',
            poNumber: '', customerVatNumber: '',
            notes: '', internalNotes: '', terms: '', vatRate: 20, pricesIncludeTax: false, discountType: 'none', discountValue: 0,
            validityDays: 30, currency: this.cfg?.currency || 'GBP',
            preparedByName: this.me?.name || '', preparedByEmail: this.me?.email || '',
            lines: [] as QuoteLine[],
        };
    }

    step1ok(): boolean { return !!(this.editing.customerName && /.+@.+\..+/.test(this.editing.customerEmail || '')); }
    step2ok(): boolean { return this.editing.lines.length > 0; }
    canNext(): boolean { return this.step === 1 ? this.step1ok() : this.step === 2 ? this.step2ok() : true; }
    canJump(target: number): boolean {
        if (target <= this.step) return true;
        if (target >= 2 && !this.step1ok()) return false;
        if (target >= 3 && !this.step2ok()) return false;
        return true;
    }
    goStep(target: number) { if (this.canJump(target)) this.step = target; }
    nextStep() { if (this.canNext() && this.step < 4) this.step++; }
    stepHint(): string {
        if (this.step === 1 && !this.step1ok()) return 'A name and a valid email unlock the next step';
        if (this.step === 2 && !this.step2ok()) return 'Add at least one line to continue';
        return '';
    }

    newQuote() {
        this.step = 1;
        this.editOffer = '';
        this.vatCustom = false;
        this.validityCustom = false;
        this.editing = this.blankQuote();
        const c = this.cfg || this.configs[0];
        if (c) {
            this.editing.channelId = c.channelId;
            this.editing.vatRate = c.defaultVatRate;
            this.editing.pricesIncludeTax = !!c.channelPricesIncludeTax;
            this.editing.terms = c.defaultTerms;
            this.editing.validityDays = c.defaultValidityDays;
        }
        this.tab = 'editor';
    }

    edit(q: any) {
        this.editOffer = q.expiryOfferPercent !== null && q.expiryOfferPercent !== undefined
            ? `This discount includes the last-chance price (${this.offerPct(q.expiryOfferPercent)} off on ${this.shortDate(q.expiryOfferAt)}). It is never applied again; saving removes the "was" price from the customer's page.`
            : '';
        this.editing = {
            id: q.id, reference: q.reference, channelId: q.channelId, customerId: q.customerId || null,
            customerName: q.customerName, customerEmail: q.customerEmail,
            customerCompany: q.customerCompany, customerPhone: q.customerPhone,
            poNumber: q.poNumber || '', customerVatNumber: q.customerVatNumber || '',
            notes: q.notes || '', internalNotes: q.internalNotes || '', terms: q.terms || '',
            vatRate: Number(q.vatRate), pricesIncludeTax: !!q.pricesIncludeTax, discountType: q.discountType, discountValue: Number(q.discountValue),
            validityDays: Number(q.validityDays) || 30, currency: q.currency || 'GBP',
            preparedByName: q.preparedByName || this.me?.name || '', preparedByEmail: q.preparedByEmail || this.me?.email || '',
            lines: (q.lines || []).map((l: any) => ({
                productVariantId: l.productVariantId, sku: l.sku, partNumber: l.partNumber || '', description: l.description,
                quantity: l.quantity, unitPricePence: l.unitPricePence, lineDiscountPercent: Number(l.lineDiscountPercent),
            })),
        };
        this.step = 1;
        this.tab = 'editor';
    }

    searchVariants() {
        clearTimeout(this.searchTimer);
        if (!this.variantSearch || this.variantSearch.length < 2) { this.variantResults = []; return; }
        const term = this.variantSearch;
        this.searchTimer = setTimeout(() => {
            this.http.get<any[]>('/quotations/variants/search', { params: { channelId: this.editing.channelId, q: this.variantSearch } })
                .subscribe({ next: r => { if (this.variantSearch !== term) return; this.variantResults = r || []; this.cdr.markForCheck(); }, error: () => undefined });
        }, 250);
    }

    addVariantLine(v: any) {
        this.editing.lines.push({
            productVariantId: v.productVariantId, sku: v.sku, partNumber: v.partNumber || '', description: v.name,
            quantity: 1, unitPricePence: Number(v.pricePence) || 0, lineDiscountPercent: 0,
        });
        this.variantSearch = '';
        this.variantResults = [];
    }

    addCustomLine() {
        this.editing.lines.push({ productVariantId: null, sku: '', partNumber: '', description: '', quantity: 1, unitPricePence: 0, lineDiscountPercent: 0 });
    }

    searchCustomers() {
        clearTimeout(this.custTimer);
        if (!this.customerSearch || this.customerSearch.length < 2) { this.customerResults = []; return; }
        const term = this.customerSearch;
        this.custTimer = setTimeout(() => {
            this.http.get<any[]>('/quotations/customers/search', { params: { q: this.customerSearch } })
                .subscribe({ next: r => { if (this.customerSearch !== term) return; this.customerResults = r || []; this.cdr.markForCheck(); }, error: () => undefined });
        }, 250);
    }

    pickCustomer(c: any) {
        this.editing.customerId = c.customerId;
        this.editing.customerName = [c.firstName, c.lastName].filter(Boolean).join(' ');
        this.editing.customerEmail = c.emailAddress;
        this.editing.customerCompany = c.company || this.editing.customerCompany;
        this.editing.customerPhone = c.phoneNumber || this.editing.customerPhone;
        this.customerSearch = '';
        this.customerResults = [];
    }

    searchStaff() {
        clearTimeout(this.staffTimer);
        if (!this.staffSearch || this.staffSearch.length < 1) { this.staffResults = []; return; }
        const term = this.staffSearch;
        this.staffTimer = setTimeout(() => {
            this.http.get<any[]>('/quotations/staff/search', { params: { q: this.staffSearch } })
                .subscribe({ next: r => { if (this.staffSearch !== term) return; this.staffResults = r || []; this.cdr.markForCheck(); }, error: () => undefined });
        }, 250);
    }

    pickStaff(st: any) {
        this.editing.preparedByName = [st.firstName, st.lastName].filter(Boolean).join(' ');
        this.editing.preparedByEmail = st.emailAddress;
        this.staffSearch = '';
        this.staffResults = [];
    }

    previewEmail(q: any) {
        window.open(`/quotations/quotes/${q.id}/preview`, '_blank');
    }

    testSend(q: any) {
        const to = this.me?.email || prompt('Send the test to which email?') || '';
        if (!to) return;
        this.busy = true;
        this.http.post<any>(`/quotations/quotes/${q.id}/test-send`, { to }).subscribe({
            next: () => { this.busy = false; this.notify.success(`Test sent to ${to}`); this.cdr.markForCheck(); },
            error: e => { this.busy = false; this.notify.error(this.errMsg(e, 'The test send')); this.cdr.markForCheck(); },
        });
    }

    extend(q: any) {
        const days = Number(prompt('Extend validity by how many days?', '30') || 0);
        if (!days) return;
        this.busy = true;
        this.http.post<any>(`/quotations/quotes/${q.id}/extend`, { days }).subscribe({
            next: () => { this.busy = false; this.notify.success('Validity extended'); this.openQuote(q.id); this.loadList(); },
            error: e => { this.busy = false; this.notify.error(e?.error?.error || 'Could not extend'); this.cdr.markForCheck(); },
        });
    }

    addComment(q: any) {
        if (!this.commentText) return;
        this.busy = true;
        this.http.post<any>(`/quotations/quotes/${q.id}/comment`, { text: this.commentText }).subscribe({
            next: () => { this.busy = false; this.commentText = ''; this.openQuote(q.id); },
            error: e => { this.busy = false; this.notify.error(e?.error?.error || 'Could not add the note'); this.cdr.markForCheck(); },
        });
    }

    // ── part numbers (0.13.0) ───────────────────────────────────────────
    /** The partNumbers option is set: the editor shows the per-line part number column. */
    partNumbersOn(): boolean { return !!this.meta?.partNumbers?.configured; }
    partLabel(): string { return this.meta?.partNumbers?.label || 'Part no.'; }
    /** Mirrors the server's customerLineCode (src/part-numbers.ts): what the customer sees under the line. */
    customerCode(l: QuoteLine): string {
        const pn = String(l?.partNumber || '').trim();
        if (pn) return `${this.partLabel()} ${pn}`;
        if (this.meta?.partNumbers?.hideSku) return '';
        return String(l?.sku || '').trim();
    }

    toPence(v: any): number { return Math.max(0, Math.round(Number(v || 0) * 100)); }

    lineTotal(l: QuoteLine): number {
        const disc = Math.min(100, Math.max(0, Number(l.lineDiscountPercent || 0)));
        return Math.round(Math.max(0, l.quantity) * Math.max(0, l.unitPricePence) * (1 - disc / 100));
    }

    itemsTotal(): number {
        return this.editing.lines.reduce((s: number, l: QuoteLine) => s + this.lineTotal(l), 0);
    }

    /** Mirrors the server's quoteTotals (src/pricing.ts), VAT-inclusive prices included. */
    preview() {
        const sub = this.itemsTotal();
        let disc = 0;
        if (this.editing.discountType === 'percent') disc = Math.round((sub * Math.min(100, Math.max(0, this.editing.discountValue))) / 100);
        if (this.editing.discountType === 'fixed') disc = Math.min(sub, Math.max(0, Math.floor(this.editing.discountValue)));
        const rate = Math.min(100, Math.max(0, Number(this.editing.vatRate) || 0));
        if (!this.editing.pricesIncludeTax) {
            const vat = Math.round(((sub - disc) * rate) / 100);
            return { subTotalPence: sub, discountPence: disc, vatPence: vat, totalPence: sub - disc + vat };
        }
        const net = (g: number) => rate ? Math.round((g * 100) / (100 + rate) + Number.EPSILON) : g;
        const total = sub - disc;
        const totalNet = net(total);
        const discNet = net(disc);
        return { subTotalPence: totalNet + discNet, discountPence: discNet, vatPence: total - totalNet, totalPence: total };
    }

    previewRows() {
        const p = this.preview();
        return this.totalsRows({ ...p, vatRate: this.editing.vatRate, pricesIncludeTax: this.editing.pricesIncludeTax,
            lines: this.editing.lines.map((l: QuoteLine) => ({ totalPence: this.lineTotal(l) })) });
    }

    /** Mirrors the server's totalsRows (src/pricing.ts). */
    totalsRows(q: any): Array<{ label: string; pence: number; negative?: boolean; grand?: boolean }> {
        const n = (v: any) => Number(v || 0);
        const pct = `${Number(q.vatRate || 0).toFixed(2).replace(/\.?0+$/, '')}%`;
        const inclusive = q.pricesIncludeTax === true || q.pricesIncludeTax === 1 || q.pricesIncludeTax === '1';
        if (!inclusive) {
            const rows: Array<{ label: string; pence: number; negative?: boolean; grand?: boolean }> = [{ label: 'Subtotal', pence: n(q.subTotalPence) }];
            if (n(q.discountPence) > 0) rows.push({ label: 'Discount', pence: n(q.discountPence), negative: true });
            rows.push({ label: `VAT (${pct})`, pence: n(q.vatPence) }, { label: 'Total', pence: n(q.totalPence), grand: true });
            return rows;
        }
        const gross = (q.lines || []).reduce((s: number, l: any) => s + n(l.totalPence), 0);
        const disc = Math.max(0, gross - n(q.totalPence));
        const rows: Array<{ label: string; pence: number; negative?: boolean; grand?: boolean }> = [{ label: 'Subtotal (inc. VAT)', pence: gross }];
        if (disc > 0) rows.push({ label: 'Discount', pence: disc, negative: true });
        rows.push({ label: 'Total', pence: n(q.totalPence), grand: true }, { label: `Includes VAT (${pct})`, pence: n(q.vatPence) });
        return rows;
    }

    valid(): boolean {
        return !!(this.editing.customerName && /.+@.+\..+/.test(this.editing.customerEmail || '') && this.editing.lines.length);
    }

    save(andSend: boolean) {
        this.busy = true;
        const req = this.editing.id
            ? this.http.put<any>(`/quotations/quotes/${this.editing.id}`, this.editing)
            : this.http.post<any>('/quotations/quotes', this.editing);
        req.subscribe({
            next: q => {
                if (andSend) {
                    this.http.post<any>(`/quotations/quotes/${q.id}/send`, {}).subscribe({
                        next: () => { this.busy = false; this.notify.success(`Quote ${q.reference} sent`); this.finishEdit(q.id); },
                        error: e => { this.busy = false; this.notify.error('Saved as a draft, but ' + this.errMsg(e, 'sending it').replace(/^./, c => c.toLowerCase())); this.finishEdit(q.id); },
                    });
                } else {
                    this.busy = false;
                    this.notify.success(`Quote ${q.reference} saved`);
                    this.finishEdit(q.id);
                }
            },
            error: e => { this.busy = false; this.notify.error(e?.error?.error || 'Save failed'); this.cdr.markForCheck(); },
        });
    }

    private finishEdit(id: number) {
        this.editing = this.blankQuote();
        this.tab = 'quotes';
        this.loadList();
        this.loadStats();
        this.loadSetup();
        this.openQuote(id);
        this.cdr.markForCheck();
    }

    // ── settings ────────────────────────────────────────────────────────
    saveConfig() {
        if (!this.cfg) return;
        this.busy = true;
        this.http.post<any>('/quotations/config', this.cfg).subscribe({
            next: () => { this.busy = false; this.notify.success('Settings saved'); this.loadSetup(); this.loadDigest(); this.cdr.markForCheck(); },
            error: () => { this.busy = false; this.notify.error('Could not save settings'); this.cdr.markForCheck(); },
        });
    }

    // ── shared helpers ──────────────────────────────────────────────────
    offerPct(v: any): string { return `${Number(Number(v || 0).toFixed(2))}%`; }
    shortDate(d: any): string {
        const dt = d ? new Date(d) : null;
        return dt && !isNaN(dt.getTime()) ? dt.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
    }
    /** The quote's last-chance price, for the detail panel: applied (when, how much, the total before) or not offered. */
    offerLine(q: any): string {
        if (!q?.expiryOfferAt) return '';
        const when = this.shortDate(q.expiryOfferAt);
        if (q.expiryOfferPercent === null || q.expiryOfferPercent === undefined) return `Not offered (${when}): the activity below says why.`;
        const was = q.preOfferTotalPence !== null && q.preOfferTotalPence !== undefined
            ? ` (was ${this.money(Number(q.preOfferTotalPence), q.currency)})`
            : ', kept in the discount; edited or copied since, so the customer no longer sees a "was" price';
        return `${this.offerPct(q.expiryOfferPercent)} off on ${when}${was}. It is never applied twice.`;
    }
    money(pence: number, currency = 'GBP'): string {
        const sym: any = { GBP: '£', USD: '$', EUR: '€', AUD: 'A$', CAD: 'C$' };
        return `${sym[currency] ?? currency + ' '}${((Number(pence) || 0) / 100).toFixed(2)}`;
    }

    copyUpdateCmd() {
        const cmd = `npm install @huloglobal/vendure-plugin-quotations@${this.meta?.update?.latest || 'latest'}`;
        navigator.clipboard?.writeText(cmd).then(() => {
            this.cmdCopied = true; this.cdr.markForCheck();
            setTimeout(() => { this.cmdCopied = false; this.cdr.markForCheck(); }, 2000);
        });
    }

    runSelfUpdate() {
        const target = this.meta?.update?.latest;
        if (!target || this.updating) return;
        this.updating = true;
        this.updateProgress = 'Installing…';
        this.cdr.markForCheck();
        this.http.post<any>('/quotations/update/run', { version: target }).subscribe({
            next: r => {
                if (r?.restartScheduled) {
                    this.updateProgress = 'Restarting…';
                    this.notify.success(r.message || 'Updated — server restarting');
                    this.pollAfterRestart(target);
                } else {
                    this.updating = false;
                    this.notify.success(r?.message || 'Installed — restart the server to load it');
                }
                this.cdr.markForCheck();
            },
            error: e => {
                this.updating = false;
                this.notify.error(e?.error?.message || 'Update failed — nothing was changed');
                this.cdr.markForCheck();
            },
        });
    }

    private pollAfterRestart(target: string, attempt = 0) {
        if (attempt > 40) {
            this.updating = false;
            this.notify.error('The server has not come back yet — check your process manager');
            this.cdr.markForCheck();
            return;
        }
        setTimeout(() => {
            this.http.get<any>('/quotations/meta').subscribe({
                next: m => {
                    const v = m?.version || m?.update?.current;
                    if (v === target) {
                        this.updating = false;
                        this.meta = m;
                        this.notify.success(`Now running v${target}`);
                        this.cdr.markForCheck();
                    } else {
                        this.pollAfterRestart(target, attempt + 1);
                    }
                },
                error: () => this.pollAfterRestart(target, attempt + 1),
            });
        }, 3000);
    }

    sendRemindMe() {
        if (!this.remindEmail) return;
        this.remindMeSending = true;
        this.http.post<any>('/quotations/eval/remind-me', { email: this.remindEmail }).subscribe({
            next: () => { this.remindMeSending = false; this.remindMeSent = true; this.cdr.markForCheck(); },
            error: () => { this.remindMeSending = false; this.notify.error('Could not save the reminder — try again'); this.cdr.markForCheck(); },
        });
    }

    // Buy-from-admin: opens HULO checkout in a new tab; the licence server
    // binds the purchase to this install and the key installs itself.
    buyPlan: 'monthly' | 'annual' | 'lifetime' = 'monthly';
    buying = false;
    claim: any = null;
    private claimTimer: any = null;
    buyLicence() {
        this.buying = true;
        this.http.post<any>('/quotations/licence/purchase-link', { plan: this.buyPlan }).subscribe({
            next: r => {
                this.buying = false;
                if (r?.url) {
                    window.open(r.url, '_blank', 'noopener');
                    this.claim = { state: 'pending' };
                    this.startClaimPoll();
                }
                this.cdr.markForCheck();
            },
            error: e => { this.buying = false; this.notify.error(e?.error?.message || 'Could not start checkout — try again shortly'); this.cdr.markForCheck(); },
        });
    }
    checkClaim(force = false) {
        this.http.get<any>('/quotations/licence/claim-status' + (force ? '?check=1' : '')).subscribe({
            next: r => {
                const wasPending = this.claim?.state === 'pending';
                this.claim = r;
                if (r?.state === 'pending') { if (!this.claimTimer) this.startClaimPoll(); }
                else this.stopClaimPoll();
                if (r?.licensed && (wasPending || r?.state === 'installed') && !this.meta?.licensed) {
                    this.notify.success('Licence installed — all features enabled');
                    this.http.get<any>('/quotations/meta').subscribe({ next: m => { this.meta = m; this.cdr.markForCheck(); }, error: () => undefined });
                }
                this.cdr.markForCheck();
            },
            error: () => undefined,
        });
    }
    private startClaimPoll() { this.stopClaimPoll(); this.claimTimer = setInterval(() => this.checkClaim(false), 15000); }
    private stopClaimPoll() { if (this.claimTimer) { clearInterval(this.claimTimer); this.claimTimer = null; } }
    ngOnDestroy() { this.stopClaimPoll(); clearTimeout(this.searchTimer); clearTimeout(this.custTimer); clearTimeout(this.staffTimer); }

    portalOpening = false;
    licenceLabel(): string {
        const l: any = this.meta?.licence;
        if (!l) return 'active licence';
        const d = (s: string) => new Date(s).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
        if (l.master) return 'master licence — covers every HULO plugin on this server';
        if (l.plan === 'lifetime') return 'lifetime licence — never expires, every update included';
        if (l.trialEndsAt && new Date(l.trialEndsAt).getTime() > Date.now()) {
            return `free trial on the ${l.plan} plan — first charge on ${d(l.trialEndsAt)}; cancel any time before then via Manage billing`;
        }
        return `${l.plan} subscription — renews automatically${l.expiresAt ? ' (current key valid until ' + d(l.expiresAt) + ')' : ''}`;
    }
    openPortal() {
        this.portalOpening = true;
        this.http.post<any>('/quotations/licence/portal-link', {}).subscribe({
            next: r => { this.portalOpening = false; if (r?.url) window.open(r.url, '_blank', 'noopener'); this.cdr.markForCheck(); },
            error: e => { this.portalOpening = false; this.notify.error(e?.error?.message || 'Could not open the billing portal'); this.cdr.markForCheck(); },
        });
    }
    buyLifetime() { this.buyPlan = 'lifetime'; this.buyLicence(); }

    activateLicence() {
        const key = (this.licenceKeyInput || '').trim();
        if (!key) return;
        this.activating = true;
        this.http.post<any>('/quotations/licence/activate', { key }).subscribe({
            next: r => {
                this.activating = false;
                this.notify.success(r?.message || 'Licence activated');
                this.licenceKeyInput = '';
                this.reloadAll();
            },
            error: e => {
                this.activating = false;
                this.notify.error(e?.error?.message || 'That key could not be verified');
                this.cdr.markForCheck();
            },
        });
    }
}
