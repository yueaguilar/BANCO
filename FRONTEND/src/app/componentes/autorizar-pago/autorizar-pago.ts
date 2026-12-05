import { CommonModule } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Component, OnInit } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { PaymentAuthorization, PaymentAuthorizationService } from '../../services/payment-authorization.service';

@Component({
  selector: 'app-autorizar-pago', standalone: true, imports: [CommonModule, RouterLink],
  templateUrl: './autorizar-pago.html', styleUrl: './autorizar-pago.css'
})
export class AutorizarPago implements OnInit {
  payment?: PaymentAuthorization;
  loading = true;
  approving = false;
  error = '';
  private id = '';
  constructor(private readonly route: ActivatedRoute, private readonly payments: PaymentAuthorizationService) {}
  get amountMajor(): number { return Number(this.payment?.amount_minor ?? 0) / 100; }
  ngOnInit(): void {
    this.id = this.route.snapshot.paramMap.get('id') || '';
    if (!/^[0-9a-f-]{36}$/i.test(this.id)) { this.error='La solicitud de pago no es válida.'; this.loading=false; return; }
    this.payments.get(this.id).subscribe({next:r=>{this.payment=r.data;this.loading=false;},error:e=>{this.error=this.message(e);this.loading=false;}});
  }
  approve(): void {
    if(!this.payment || this.payment.status!=='pending' || this.approving)return;
    this.approving=true; this.error='';
    this.payments.approve(this.id).subscribe({next:r=>{
      let callback:URL;
      try { callback=new URL(r.data.redirectUrl); } catch { this.error='No se pudo abrir el retorno seguro al comercio.';this.approving=false;return; }
      if(callback.protocol!=='https:'){this.error='La dirección de retorno bancaria no es segura.';this.approving=false;return;}
      window.location.assign(callback.toString());
    },error:e=>{this.error=this.message(e);this.approving=false;}});
  }
  private message(error:unknown):string {
    const status=error instanceof HttpErrorResponse?error.status:0;
    if(status===401)return 'La sesión bancaria expiró. Vuelve a iniciar sesión para autorizar.';
    if(status===403)return 'La sesión actual no puede autorizar esta operación.';
    if(status===404)return 'La solicitud de pago ya no está disponible.';
    if(status===409)return 'La solicitud venció o ya fue utilizada.';
    return 'No fue posible consultar o autorizar el pago. Intenta de nuevo.';
  }
}
