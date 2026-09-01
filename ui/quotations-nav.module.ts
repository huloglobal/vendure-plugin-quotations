import { NgModule } from '@angular/core';
import { SharedModule, addNavMenuItem } from '@vendure/admin-ui/core';

/**
 * Registers the "Quotations" entry in the admin nav under Sales —
 * quoting lives where orders live.
 */
@NgModule({
    imports: [SharedModule],
    providers: [
        addNavMenuItem(
            {
                id: 'hulo-quotations',
                label: 'Quotations',
                routerLink: ['/extensions/quotations'],
                icon: 'file-group',
                requiresPermission: 'ReadSettings',
            },
            'sales',
        ),
    ],
})
export class QuotationsNavModule {}
