import { test } from 'node:test';
import assert from 'node:assert/strict';
import { xeroErrorText } from '../functions/api/_xero.js';

test('a Xero validation error shows its reasons, not the echoed invoice', () => {
    const body = JSON.stringify({
        ErrorNumber: 10, Type: 'ValidationException', Message: 'A validation exception occurred',
        Elements: [{
            Type: 'ACCREC', InvoiceNumber: 'INV-0163', Reference: '4504780776',
            LineItems: [{ ItemCode: 'FR-08', ValidationErrors: [{ Message: 'Item code \'FR-08\' is not valid' }] }],
            ValidationErrors: [{ Message: 'The TaxType code \'ZERORATED\' does not exist or cannot be used for this type of transaction.' },
                               { Message: 'Item code \'FR-08\' is not valid' }],
        }],
    });
    assert.equal(xeroErrorText(body),
        "The TaxType code 'ZERORATED' does not exist or cannot be used for this type of transaction.; Item code 'FR-08' is not valid");
});

test('other Xero errors fall back to their message or the raw text', () => {
    assert.equal(xeroErrorText(JSON.stringify({ Type: 'X', Detail: 'Token expired' })), 'Token expired');
    assert.equal(xeroErrorText('plain text'), 'plain text');
    assert.match(xeroErrorText('<html><body>Access Denied Reference #18.abc</body></html>'), /Access Denied, reference 18\.abc/);
});
