import type { ContactFieldName } from '../core/state.js';

/**
 * EspoCRM DOM contract, verified against https://demo.us.espocrm.com/ (EspoCRM 8.x).
 * EspoCRM marks fields and actions with stable `data-name` / `data-action` attributes, which are
 * far more stable than visible labels (which are localized) or generated class names.
 */
export const SALUTATION_OPTIONS = ['Mr.', 'Ms.', 'Mrs.', 'Dr.'] as const;

export const ESPO_SELECTORS = {
  loginButton: 'button#btn-login[type="submit"]',
  navToggle: 'button.navbar-toggle[data-action="toggleCollapsable"]',
  navContacts: 'li[data-name="Contact"] > a.nav-link[href="#Contact"]',
  createContactBtn: 'a[data-name="create"][data-action="create"][href="#Contact/create"]',
  saveBtn: 'button[data-action="save"][data-name="save"]',
  cancelBtn: 'button[data-action="cancel"][data-name="cancel"]',
  duplicateSaveBtn: '.modal-dialog button[data-name="save"]',
  discardConfirmBtn: '.modal-dialog button[data-name="confirm"], .modal-dialog button.btn-danger',
  detailHeaderTitle: '.page-header h3.header-title .header-breadcrumbs .breadcrumb-item .title',
  detailDropdownToggle: '.detail-button-container .dropdown-toggle',
  detailDeleteAction: '.detail-button-container a[data-action="delete"]',
  detailRestoreAction: '.detail-button-container a[data-action="restoreDeleted"]',
  deleteConfirmBtn: '.modal-dialog button.btn-danger, .modal-dialog button[data-name="confirm"]',
  listSearchInput: 'input[data-name="textFilter"]',
  listSearchBtn: 'button[data-action="search"]',
  autocompleteSuggestion: '.autocomplete-suggestions .autocomplete-suggestion',
  salutationItem: '.cell[data-name="name"] .selectize-input .item',
  /** `value` comes from the SALUTATION_OPTIONS allowlist (or ''), never from free text. */
  salutationOption: (value: string) =>
    `.cell[data-name="name"] .selectize-dropdown-content .option[data-value="${value}"]`,
  accountTag: '.cell[data-name="accounts"] .link-multiple-item',
  accountRemoveBtn: '.cell[data-name="accounts"] .link-multiple-item a.remove',
  validationText: '.has-error .help-block, .popover .popover-content',
} as const;

/** Visible signal that EspoCRM's client-side validation stopped a save. */
export const VALIDATION_SELECTOR = '.record .has-error, .popover .popover-content';

export const FIELD_SELECTORS: Record<ContactFieldName, string> = {
  salutation: '.cell[data-name="name"] .selectize-control',
  firstName: 'input[data-name="firstName"]',
  lastName: 'input[data-name="lastName"]',
  email: '.cell[data-name="emailAddress"] input[type="email"].form-control.email-address',
  phone: '.cell[data-name="phoneNumber"] input.form-control.phone-number',
  account: '.cell[data-name="accounts"] input.main-element.form-control[placeholder="Select"]',
  description: 'textarea[data-name="description"]',
  addressStreet: 'textarea[data-name="addressStreet"]',
  addressCity: 'input[data-name="addressCity"]',
  addressCountry: 'input[data-name="addressCountry"]',
};

export const FIELD_CONTAINER_SELECTORS: Record<ContactFieldName, string> = {
  salutation: '.cell[data-name="name"] .selectize-control',
  firstName: 'input[data-name="firstName"]',
  lastName: 'input[data-name="lastName"]',
  email: '.cell[data-name="emailAddress"]',
  phone: '.cell[data-name="phoneNumber"]',
  account: '.cell[data-name="accounts"]',
  description: '.cell[data-name="description"]',
  addressStreet: 'textarea[data-name="addressStreet"]',
  addressCity: 'input[data-name="addressCity"]',
  addressCountry: 'input[data-name="addressCountry"]',
};
