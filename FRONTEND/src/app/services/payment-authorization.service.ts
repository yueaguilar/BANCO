import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { API_URL } from '../api-config';

export interface PaymentAuthorization {
  id: string;
  amount_minor: string | number;
  currency: string;
  order_reference: string;
  status: string;
  expires_at: string;
  merchant_name: string;
}

@Injectable({ providedIn: 'root' })
export class PaymentAuthorizationService {
  private readonly base = `${API_URL}/api/integrations/payment-authorizations`;
  constructor(private readonly http: HttpClient) {}
  get(id: string) { return this.http.get<{success:boolean; data:PaymentAuthorization}>(`${this.base}/${encodeURIComponent(id)}`, {withCredentials:true}); }
  approve(id: string) { return this.http.post<{success:boolean; data:{redirectUrl:string;amountMinor:number;currency:string;orderReference:string}}>(`${this.base}/${encodeURIComponent(id)}/approve`, {}, {withCredentials:true}); }
}
