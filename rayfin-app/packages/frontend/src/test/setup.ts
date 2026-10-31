//-----------------------------------------------------------------------
// <copyright company="Microsoft Corporation">
//        Copyright (c) Microsoft Corporation.  All rights reserved.
//        Licensed under the MIT license. See LICENSE file in the project root for full license information.
// </copyright>
//-----------------------------------------------------------------------

import '@testing-library/jest-dom';
import { configure } from '@testing-library/react';

// jsdom role queries are slow when several suites share a busy machine; the default 1 s wait is too tight and made specs flaky.
configure({ asyncUtilTimeout: 5_000 });
